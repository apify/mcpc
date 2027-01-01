/**
 * Bridge client for CLI-to-bridge IPC communication
 * Simple low-level client - connects to Unix socket and sends messages
 *
 * Responsibilities:
 * - Socket connection/disconnection
 * - Sending requests and receiving responses
 * - Message framing (newline-delimited JSON)
 *
 * NOT responsible for:
 * - Bridge process and socket lifecycle (that's bridge-manager's job)
 * - Health checking (that's bridge-manager's job)
 * - Bridge restart/reconnect logic (that's SessionClient's job). connect() does
 *   briefly retry a *not-yet-listening* socket right after a bridge spawns, but it
 *   never restarts a bridge.
 */

import { connect, type Socket } from 'net';
import { EventEmitter } from 'events';
import type {
  ElicitAnswer,
  ElicitCancelReason,
  ElicitRequestPayload,
  EventStreamUpdate,
  IpcMessage,
  TaskUpdate,
  X402WalletCredentials,
} from './types.js';
import { createLogger } from './logger.js';
import {
  NetworkError,
  ClientError,
  ServerError,
  RpcError,
  AuthError,
  IpcTimeoutError,
} from './errors.js';
import { generateRequestId, sleep } from './utils.js';
import { IpcLineBuffer, MAX_IPC_MESSAGE_CHARS, ipcMessageTooLargeText } from './ipc-line-buffer.js';

const logger = createLogger('bridge-client');

// Default timeout for IPC requests to the bridge (3 minutes)
const REQUEST_TIMEOUT_MILLIS = 3 * 60 * 1000;

/**
 * Extra margin added to the CLI-side IPC timer on top of an explicit `--timeout`.
 * The bridge arms its own MCP request timer with the same `--timeout` value; the
 * margin guarantees the bridge's typed timeout error (a ServerError with context)
 * always wins the race against the CLI's blunt IPC timeout, instead of the CLI
 * misdiagnosing a healthy bridge as unresponsive.
 */
const IPC_TIMEOUT_MARGIN_MILLIS = 10_000;

// Timeout for initial socket connection (5 seconds)
const CONNECT_TIMEOUT_MILLIS = 5 * 1000;

/**
 * Default budget for retrying transient connect failures (ECONNREFUSED/ENOENT).
 * A freshly spawned or just-restarted bridge may not accept connections the instant
 * its socket file appears — notably a stale socket left by a prior bridge that
 * reused the same PID, which the new bridge removes and recreates as it starts up.
 * Retrying briefly rides that out instead of failing the command (e.g. on a rapid
 * `restart`). Callers connecting to an established bridge that should fail fast pass
 * `retryTimeoutMillis: 0`.
 */
const DEFAULT_CONNECT_RETRY_MILLIS = 5_000;

/**
 * Delay between connect retries: a base plus random jitter, so that many clients
 * retrying at once (e.g. parallel bridges in tests) don't wake in lockstep and
 * hammer their sockets on the same cadence. Averages ~75ms.
 */
const CONNECT_RETRY_BASE_MILLIS = 50;
const CONNECT_RETRY_JITTER_MILLIS = 50;

/**
 * Answers an elicitation the bridge passes on. `onCancel` registers what to do when it is
 * called off while the handler runs; after a URL was accepted, the callback stays registered
 * to hear that the browser step is complete.
 */
export type ElicitHandler = (
  request: ElicitRequestPayload,
  signals: { onCancel: (callback: (reason: ElicitCancelReason) => void) => void }
) => Promise<ElicitAnswer>;

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  /** Gives up on the request. Absent for a stream, and while the user is being asked. */
  timeoutId?: NodeJS.Timeout;
  /** (Re)starts that timer. Absent for a stream. */
  armTimeout?: () => void;
  /** Elicitations of this request the user has not answered yet. */
  openElicits: number;
}

export class BridgeClient extends EventEmitter {
  private socket: Socket | null = null;
  private socketPath: string;
  private buffer = new IpcLineBuffer();
  private pendingRequests = new Map<string, PendingRequest>();
  private elicitHandler: ElicitHandler | undefined;
  private elicitInteractive = false;
  /** Elicitations are answered one at a time, so that prompts never mix on the screen. */
  private elicitQueue: Promise<void> = Promise.resolve();
  /** What the bridge called off, for elicitations still waiting in the queue. */
  private canceledElicits = new Map<string, ElicitCancelReason>();
  private elicitCancelCallbacks = new Map<string, (reason: ElicitCancelReason) => void>();

  constructor(socketPath: string) {
    super();
    this.socketPath = socketPath;
  }

  /**
   * Answer elicitations with `handler`. Only a client with a handler is ever asked: it says
   * so on every request it sends, and the bridge declines for all others.
   */
  setElicitHandler(handler: ElicitHandler, options: { interactive: boolean }): void {
    this.elicitHandler = handler;
    this.elicitInteractive = options.interactive;
  }

  /**
   * Connect to the bridge socket.
   *
   * Transient failures (ECONNREFUSED/ENOENT) are retried for up to `retryTimeoutMillis`
   * (default {@link DEFAULT_CONNECT_RETRY_MILLIS}) to ride out the brief window where a
   * just-spawned bridge has created its socket file but is not yet accepting
   * connections. Pass `retryTimeoutMillis: 0` to fail fast (e.g. when connecting to an
   * already-established bridge).
   *
   * Throws NetworkError if connection fails or times out.
   */
  async connect(options?: { retryTimeoutMillis?: number }): Promise<void> {
    if (this.socket) {
      return; // Already connected
    }

    const retryTimeoutMillis = options?.retryTimeoutMillis ?? DEFAULT_CONNECT_RETRY_MILLIS;
    const deadline = retryTimeoutMillis > 0 ? Date.now() + retryTimeoutMillis : 0;

    for (;;) {
      try {
        await this.connectOnce();
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === 'ECONNREFUSED' || code === 'ENOENT';
        if (deadline > 0 && transient && Date.now() < deadline) {
          logger.debug(`Bridge socket not ready yet (${code}), retrying...`);
          await sleep(CONNECT_RETRY_BASE_MILLIS + Math.random() * CONNECT_RETRY_JITTER_MILLIS);
          continue;
        }
        // Preserve an already-typed NetworkError (e.g. timeout); wrap raw socket errors.
        if (error instanceof NetworkError) {
          throw error;
        }
        throw new NetworkError(`Failed to connect to bridge: ${(error as Error).message}`);
      }
    }
  }

  /**
   * A single connection attempt. Rejects with the raw socket error (preserving
   * its `.code`) so connect() can decide whether the failure is retryable.
   */
  private connectOnce(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      logger.debug(`Connecting to bridge socket: ${this.socketPath}`);

      let settled = false;
      const settle = (fn: () => void): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timeoutId);
          fn();
        }
      };

      // Connection timeout
      const timeoutId = setTimeout(() => {
        settle(() => {
          logger.debug(`Socket connection timeout after ${CONNECT_TIMEOUT_MILLIS}ms`);
          if (this.socket) {
            this.socket.destroy();
            this.socket = null;
          }
          reject(new NetworkError(`Connection to bridge timed out`));
        });
      }, CONNECT_TIMEOUT_MILLIS);

      this.socket = connect(this.socketPath);

      this.socket.on('connect', () => {
        settle(() => {
          logger.debug('Connected to bridge socket');
          this.setupSocket();
          resolve();
        });
      });

      this.socket.on('error', (error) => {
        settle(() => {
          logger.debug('Socket connection error:', error.message);
          this.socket = null;
          reject(error);
        });
      });
    });
  }

  /**
   * Set up socket event handlers for ongoing communication
   */
  private setupSocket(): void {
    if (!this.socket) return;

    this.socket.on('data', (data) => {
      this.buffer.append(data);

      // Process complete JSON messages (newline-delimited)
      for (const line of this.buffer.drainLines()) {
        if (line.trim()) {
          try {
            const message = JSON.parse(line) as IpcMessage;
            this.handleMessage(message);
          } catch (error) {
            logger.error('Failed to parse message:', error);
          }
        }
      }

      // Memory backstop. The bridge never sends a frame this large (it answers with
      // an error instead), so this is not a crash: fail the pending requests with a
      // non-network error, which callers must not answer by restarting the bridge.
      if (this.buffer.overflowed) {
        logger.error(`IPC message exceeded ${MAX_IPC_MESSAGE_CHARS} chars, destroying socket`);
        this.socket?.destroy();
        this.cleanup(
          new ServerError(ipcMessageTooLargeText('Response from the bridge', MAX_IPC_MESSAGE_CHARS))
        );
      }
    });

    this.socket.on('end', () => {
      logger.debug('Socket disconnected');
      this.cleanup();
    });

    this.socket.on('error', (error) => {
      logger.debug('Socket error:', error);
      this.cleanup();
    });
  }

  /**
   * Handle an incoming message from the bridge
   */
  private handleMessage(message: IpcMessage): void {
    logger.debug('Received message:', { type: message.type, id: message.id });

    if (message.type === 'response' && message.id) {
      const pending = this.pendingRequests.get(message.id);

      if (pending) {
        clearTimeout(pending.timeoutId);
        this.pendingRequests.delete(message.id);

        if (message.error) {
          // Convert error code to appropriate error type
          let error: Error;
          switch (message.error.code) {
            case 1:
              error = new ClientError(message.error.message);
              break;
            case 2:
              error = message.error.rpcError
                ? new RpcError(message.error.message, message.error.rpcError)
                : new ServerError(message.error.message);
              break;
            case 3:
              error = new NetworkError(message.error.message);
              break;
            case 4:
              error = new AuthError(message.error.message);
              break;
            default:
              error = new Error(message.error.message);
          }
          pending.reject(error);
        } else {
          pending.resolve(message.result);
        }
      }
    } else if (message.type === 'task-update' && message.id && message.taskUpdate) {
      // Emit task update keyed by request ID so the right caller gets it
      const update: TaskUpdate = message.taskUpdate;
      logger.debug(`Received task update for request ${message.id}:`, update.status);
      this.emit(`task-update:${message.id}`, update);
    } else if (message.type === 'stream-update' && message.id && message.streamUpdate) {
      this.emit(`stream-update:${message.id}`, message.streamUpdate);
    } else if (message.type === 'elicit-request' && message.id && message.elicitRequest) {
      this.handleElicitRequest(message.id, message.elicitRequest);
    } else if (message.type === 'elicit-cancel' && message.elicitCancel) {
      this.cancelElicit(message.elicitCancel.elicitId, message.elicitCancel.reason);
    }
    // Ignore other message types (health-ok, etc.)
  }

  /**
   * Have the handler answer an elicitation. The user may take any time, so the request it
   * belongs to cannot time out meanwhile; afterwards it gets its full timeout again.
   */
  private handleElicitRequest(requestId: string, request: ElicitRequestPayload): void {
    const pending = this.pendingRequests.get(requestId);
    if (pending) {
      pending.openElicits += 1;
      clearTimeout(pending.timeoutId);
      delete pending.timeoutId;
    }
    this.elicitQueue = this.elicitQueue.then(async () => {
      const answer = await this.answerElicit(request);
      if (pending) {
        pending.openElicits -= 1;
        if (pending.openElicits === 0 && this.pendingRequests.get(requestId) === pending) {
          pending.armTimeout?.();
        }
      }
      if (answer && this.socket) {
        this.send({
          type: 'elicit-response',
          elicitResponse: { elicitId: request.elicitId, ...answer },
        });
      }
    });
  }

  /** Run the handler. Returns undefined when the bridge called the elicitation off before. */
  private async answerElicit(request: ElicitRequestPayload): Promise<ElicitAnswer | undefined> {
    const { elicitId } = request;
    if (!this.elicitHandler) return { action: 'decline' };
    if (this.canceledElicits.delete(elicitId)) return undefined;

    let answer: ElicitAnswer = { action: 'decline' };
    try {
      answer = await this.elicitHandler(request, {
        onCancel: (callback) => this.elicitCancelCallbacks.set(elicitId, callback),
      });
    } catch (error) {
      logger.warn('Failed to answer an elicitation, declining it:', error);
    }
    if (request.mode !== 'url' || answer.action !== 'accept') {
      this.elicitCancelCallbacks.delete(elicitId);
    }
    return answer;
  }

  private cancelElicit(elicitId: string, reason: ElicitCancelReason): void {
    logger.debug(`Elicitation ${elicitId} called off: ${reason}`);
    const callback = this.elicitCancelCallbacks.get(elicitId);
    if (callback) {
      this.elicitCancelCallbacks.delete(elicitId);
      callback(reason);
    } else {
      this.canceledElicits.set(elicitId, reason);
    }
  }

  /** The envelope fields that tell the bridge whether this client can be asked. */
  private elicitSupport(): Pick<IpcMessage, 'elicit'> {
    if (!this.elicitHandler) return {};
    return { elicit: { supported: true, interactive: this.elicitInteractive } };
  }

  /**
   * Send a request to the bridge and wait for response
   * Uses 3-minute timeout for MCP operations by default, or custom timeout if provided
   * @param requestId - Optional custom request ID (used for task-update event correlation)
   */
  async request(
    method: string,
    params?: unknown,
    timeoutSecs?: number,
    requestId?: string
  ): Promise<unknown> {
    if (!this.socket) {
      throw new NetworkError('Not connected to bridge');
    }

    const id = requestId || generateRequestId();

    const message: IpcMessage = {
      type: 'request',
      id,
      method,
      params,
      ...(timeoutSecs !== undefined && { timeoutSecs }),
      ...this.elicitSupport(),
    };

    logger.debug('Sending request:', { id, method });

    // Use custom timeout (in seconds, convert to ms) or default. An explicit
    // timeout gets a margin on top so the bridge's own MCP timer (armed with the
    // same value) always fires first — see IPC_TIMEOUT_MARGIN_MILLIS.
    const timeoutMillis =
      timeoutSecs !== undefined
        ? timeoutSecs * 1000 + IPC_TIMEOUT_MARGIN_MILLIS
        : REQUEST_TIMEOUT_MILLIS;

    // The bridge drops a connection that sends an oversized frame, which would look
    // like a bridge crash. Refuse it here, before anything is sent.
    const data = JSON.stringify(message) + '\n';
    if (data.length > MAX_IPC_MESSAGE_CHARS) {
      throw new ClientError(ipcMessageTooLargeText('Request', data.length));
    }

    // Create promise for response
    const promise = new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve,
        reject,
        openElicits: 0,
        armTimeout: () => {
          pending.timeoutId = setTimeout(() => {
            this.pendingRequests.delete(id);
            reject(new IpcTimeoutError(`Request timeout: ${method}`));
          }, timeoutMillis);
        },
      };
      pending.armTimeout?.();
      this.pendingRequests.set(id, pending);
    });

    // Send message
    this.socket.write(data);

    return promise;
  }

  /**
   * Send a request that reports updates for as long as it runs. It has no timeout: it ends
   * when the bridge answers it, or when this client is closed.
   */
  async stream(
    method: string,
    params: unknown,
    onUpdate: (update: EventStreamUpdate) => void
  ): Promise<void> {
    if (!this.socket) {
      throw new NetworkError('Not connected to bridge');
    }
    const id = generateRequestId();
    const updateEvent = `stream-update:${id}`;
    this.on(updateEvent, onUpdate);
    try {
      const done = new Promise<unknown>((resolve, reject) => {
        this.pendingRequests.set(id, { resolve, reject, openElicits: 0 });
      });
      this.send({ type: 'request', id, method, params, ...this.elicitSupport() });
      await done;
    } finally {
      this.removeListener(updateEvent, onUpdate);
    }
  }

  /**
   * Send a one-way message (no response expected)
   */
  send(message: IpcMessage): void {
    if (!this.socket) {
      throw new NetworkError('Not connected to bridge');
    }

    logger.debug('Sending message:', { type: message.type });
    const data = JSON.stringify(message) + '\n';
    this.socket.write(data);
  }

  /**
   * Send auth credentials to bridge (one-way, no response expected)
   */
  sendAuthCredentials(credentials: {
    serverUrl: string;
    profileName: string;
    refreshToken?: string;
    accessToken?: string;
    headers?: Record<string, string>;
  }): void {
    this.send({
      type: 'set-auth-credentials',
      authCredentials: credentials,
    });
  }

  /**
   * Send x402 wallet credentials to bridge (one-way, no response expected)
   */
  sendX402Wallet(wallet: X402WalletCredentials): void {
    this.send({
      type: 'set-x402-wallet',
      x402Wallet: wallet,
    });
  }

  /**
   * Close the connection
   */
  close(): Promise<void> {
    logger.debug('Closing bridge client');
    this.cleanup();
    return Promise.resolve();
  }

  /**
   * Clean up resources
   */
  private cleanup(reason: Error = new NetworkError('Connection closed')): void {
    // Close open prompts first, so that the terminal is restored before the error is printed
    for (const elicitId of [...this.elicitCancelCallbacks.keys()]) {
      this.cancelElicit(elicitId, 'request-ended');
    }

    // Reject all pending requests
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timeoutId);
      pending.reject(reason);
      this.pendingRequests.delete(id);
    }

    if (this.socket) {
      this.socket.end();
      this.socket = null;
    }

    this.buffer.clear();
  }
}
