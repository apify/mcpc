/**
 * MCP Client wrapper
 * Wraps the @modelcontextprotocol/client (SDK v2) Client class with additional functionality
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Client as SDKClient,
  INVALID_PARAMS,
  MAX_CACHE_TTL_MS,
  ProtocolError,
  SdkHttpError,
  type ClientOptions,
} from '@modelcontextprotocol/client';
import type {
  Transport,
  McpSubscription,
  ProtocolEra,
  RequestOptions,
  StandardSchemaV1,
  SubscriptionFilter,
} from '@modelcontextprotocol/client';
import type {
  Implementation,
  DiscoverResult,
  ListToolsResult,
  CallToolResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ReadResourceResult,
  ListPromptsResult,
  GetPromptResult,
  CompleteRequestParams,
  CompleteResult,
  LoggingLevel,
  ClientCapabilities,
  ServerCapabilities,
  Tool,
} from '@modelcontextprotocol/client';
import {
  CallToolResultSchema,
  CreateTaskResultSchema,
  ListTasksResultSchema,
  GetTaskResultSchema,
  CancelTaskResultSchema,
} from '@modelcontextprotocol/core';
import {
  ListSkillsResultSchema,
  GetSkillResultSchema,
  ReadResourceDirectoryResultSchema,
} from './skills-schema.js';
import {
  ExtensionTaskSchema,
  TaskAcknowledgementSchema,
  isTerminalTaskStatus,
  validateCreatedTask,
} from './tasks-schema.js';
import { refusedRequestReason } from './raw-request.js';
import { CreatedTaskShim } from './tasks-result-shim.js';
import { EventsClient } from './events.js';
import { createNoOpLogger, type Logger } from '../lib/logger.js';
import {
  ClientError,
  ServerError,
  RpcError,
  NetworkError,
  isShutdownError,
  type JsonRpcErrorObject,
} from '../lib/errors.js';
import { fetchAllPages, MAX_PAGINATION_PAGES, sleep } from '../lib/utils.js';
import {
  isModernProtocolVersion,
  isSupportedProtocolVersion,
  discoverUnavailableMessage,
  tasksNotDeclaredMessage,
  tasksListUnavailableMessage,
  taskInputRequiredMessage,
  skillsUnavailableMessage,
  skillsNotDeclaredMessage,
  directoryReadUnavailableMessage,
  eventsUnavailableMessage,
  eventsNotDeclaredMessage,
  completionsNotDeclaredMessage,
  SERVER_INFO_META_KEY,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './protocol.js';
import { getScopedRequestTimeout } from './request-timeout.js';
import { InputFlow, getCurrentFlow, runInFlow, type ElicitationHandler } from './input-flow.js';
import {
  EVENTS_EXTENSION_KEY,
  SKILLS_EXTENSION_KEY,
  TASKS_EXTENSION_KEY,
  declaredExtensionSettings,
} from './extensions.js';
import type {
  IMcpClient,
  ListSkillsResult,
  GetSkillResult,
  ReadResourceDirectoryResult,
  ServerDetails,
  ConnectionMode,
  TransportKind,
  TaskUpdate,
  AnyTask,
  ExtensionTask,
  TasksPage,
  DetachedToolCall,
  EventDescriptor,
  EventsRequest,
  EventStreamUpdate,
  PollEventsOutcome,
  SubscribeEventsRequest,
  SubscribeEventsResult,
  WebhookTarget,
} from '../lib/types.js';
import type { JSONRPCResponse, Task } from '@modelcontextprotocol/client';

/**
 * Traverse the .cause chain to find the deepest (most specific) error message
 */
function getRootCauseMessage(error: Error): string {
  let current: Error = error;
  while (current.cause instanceof Error) {
    current = current.cause;
  }
  return current.message;
}

/**
 * Convert a task of either era to a TaskUpdate (the progress shape the bridge streams to
 * the CLI), handling exactOptionalPropertyTypes
 */
function taskToUpdate(task: AnyTask): TaskUpdate {
  const update: TaskUpdate = {
    taskId: task.taskId,
    status: task.status,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
  };
  if (task.statusMessage) {
    update.statusMessage = task.statusMessage;
  }
  return update;
}

/**
 * Polling cadence for the 2026-07-28 Tasks extension. The server's `pollIntervalMs` wins
 * when it sends one (the spec has clients honor it, and servers may rate-limit clients
 * that poll faster), clamped at both ends: a floor so a degenerate hint cannot turn
 * polling into a busy loop, and a ceiling because Node coerces a timer longer than
 * 2^31-1 ms to 1 ms — which would do the same — and no CLI command is helped by polling
 * less than every five minutes. Without a hint mcpc polls every 2 seconds, as it does for
 * 2025-11-25 tasks.
 */
const DEFAULT_TASK_POLL_INTERVAL_MILLIS = 2_000;
const MIN_TASK_POLL_INTERVAL_MILLIS = 100;
const MAX_TASK_POLL_INTERVAL_MILLIS = 300_000;

/** @internal exported for tests */
export function taskPollDelayMillis(task: ExtensionTask): number {
  const requested = task.pollIntervalMs;
  if (typeof requested !== 'number' || !(requested > 0)) return DEFAULT_TASK_POLL_INTERVAL_MILLIS;
  return Math.min(
    MAX_TASK_POLL_INTERVAL_MILLIS,
    Math.max(MIN_TASK_POLL_INTERVAL_MILLIS, requested)
  );
}

/**
 * Whether a task request failed because the server does not know the task. The Tasks
 * extension has servers answer `tasks/get` for an invalid or expired `taskId` with
 * JSON-RPC `-32602` (Invalid params), which McpClient wraps in a ServerError carrying the
 * SDK's error as `originalError`. Any other failure — a timeout, an auth error, a malformed
 * answer — says nothing about the task itself, and callers must not treat it as if it did.
 */
export function isUnknownTaskError(error: unknown): boolean {
  const details = (error as { details?: unknown } | null)?.details;
  const original = (details as { originalError?: unknown } | null)?.originalError;
  const code = (original as { code?: unknown } | null)?.code;
  return code === INVALID_PARAMS;
}

/** The methods of the server-to-client requests a task is waiting on (`inputRequests`). */
function inputRequestMethods(task: ExtensionTask): string[] {
  return Object.values(task.inputRequests ?? {}).map((request) => {
    const method = (request as { method?: unknown } | null)?.method;
    return typeof method === 'string' ? method : 'unknown request';
  });
}

/** A schema that accepts anything, for a handler that checks its params itself. */
function passthroughSchema<T>(): StandardSchemaV1<unknown, T> {
  return {
    '~standard': { version: 1, vendor: 'mcpc', validate: (value) => ({ value: value as T }) },
  };
}

/** The params of an `elicitation/create` request, as an object whatever the server sent. */
function elicitationParams(request: unknown): Record<string, unknown> {
  const params = (request as { params?: unknown } | null)?.params;
  return typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
}

/**
 * Transport with protocol version information (e.g., StreamableHTTPClientTransport)
 */
interface TransportWithProtocolVersion extends Transport {
  protocolVersion?: string;
}

/**
 * Fallback freshness window for the in-memory tools cache on stateless connections, used
 * when the server sends no `ttlMs` cache hint (see deriveToolsCacheExpiry).
 * Stateless servers (2026-07-28) may not push tools/list_changed (no standing stream), so the
 * cache would otherwise go stale silently. Stateful connections rely on notification-driven
 * invalidation and use no expiry.
 */
const STATELESS_TOOLS_CACHE_TTL_MILLIS = 60_000;

/**
 * Options for creating an MCP client
 */
export interface McpClientOptions extends ClientOptions {
  /**
   * Logger to use for client operations
   */
  logger?: Logger;

  /**
   * Request timeout in milliseconds for MCP operations.
   * Defaults to DEFAULT_REQUEST_TIMEOUT_MILLIS (60 seconds) when not specified.
   */
  requestTimeoutMillis?: number;

  /**
   * Set when the client will connect over a stdio transport. Caps the
   * version-negotiation probe timeout (see STDIO_PROBE_TIMEOUT_MILLIS).
   */
  stdioTransport?: boolean;

  /**
   * Pin the MCP protocol version instead of auto-negotiating (strict: the
   * connection fails unless the server agrees to exactly this version).
   * Must be one of SUPPORTED_PROTOCOL_VERSIONS.
   */
  protocolVersion?: string;

  /**
   * Answers the server's elicitations. Pass it together with the `elicitation` capability
   * (`buildClientCapabilities({ elicitation: true })`): one without the other is useless.
   */
  elicitationHandler?: ElicitationHandler;
}

/**
 * Transport with session termination capability (e.g., StreamableHTTPClientTransport)
 */
interface TransportWithTermination extends Transport {
  terminateSession?: () => Promise<void>;
  /** Streamable HTTP only: opens the standalone SSE stream (`GET`), see openNotificationStream. */
  resumeStream?: (lastEventId: string) => Promise<void>;
}

/**
 * Default request timeout in milliseconds (60 seconds).
 *
 * Pinned explicitly instead of relying on the MCP SDK's built-in default, so the
 * documented `--timeout` default (shown as "default: 60" in the CLI help) stays
 * accurate even if the SDK changes its own default. A config-file `timeout` or
 * the `--timeout` flag overrides it (via the constructor / runWithRequestTimeout()).
 */
const DEFAULT_REQUEST_TIMEOUT_MILLIS = 60_000;

/**
 * Backoff bounds for re-opening the `subscriptions/listen` stream (2026-07-28 connections)
 * after an unexpected remote drop. Mirrors the Streamable HTTP reconnection policy (1s → 30s).
 */
const RELISTEN_INITIAL_DELAY_MILLIS = 1_000;
const RELISTEN_MAX_DELAY_MILLIS = 30_000;

/**
 * Timeout for the connect-time `server/discover` version-negotiation probe on stdio
 * transports. Some stdio servers never answer unknown pre-`initialize` requests; the SDK
 * treats a probe timeout on a local pipe as "legacy server" and falls back to `initialize`
 * on the same stream, so a short timeout keeps connecting to such servers fast instead of
 * waiting out the full request timeout. Not applied to HTTP, where probe silence means an
 * outage and the SDK rejects instead of falling back.
 */
const STDIO_PROBE_TIMEOUT_MILLIS = 5_000;

/**
 * Compute the SDK version-negotiation options for an optional `--protocol-version` pin.
 *
 * - No pin: probe with `server/discover` and talk 2026-07-28 when the server supports
 *   it, falling back to the legacy `initialize` handshake on the same connection.
 * - Modern pin (2026-07-28+): the SDK's `{ pin }` mode — the server must offer exactly
 *   that revision, no fallback.
 * - Legacy pin: plain `initialize` handshake (no probe) offering only the pinned
 *   version; the SDK rejects the connection if the server counter-offers anything else.
 *
 * Exported for unit tests.
 */
export function resolveVersionOptions(
  protocolVersion: string | undefined,
  stdioTransport: boolean | undefined
): Pick<ClientOptions, 'versionNegotiation' | 'supportedProtocolVersions'> {
  const probe = stdioTransport ? { probe: { timeoutMs: STDIO_PROBE_TIMEOUT_MILLIS } } : {};
  if (protocolVersion === undefined) {
    return { versionNegotiation: { mode: 'auto', ...probe } };
  }
  if (!isSupportedProtocolVersion(protocolVersion)) {
    throw new ClientError(
      `Unsupported MCP protocol version: ${protocolVersion}\n` +
        `Supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`
    );
  }
  if (isModernProtocolVersion(protocolVersion)) {
    return { versionNegotiation: { mode: { pin: protocolVersion }, ...probe } };
  }
  return {
    versionNegotiation: { mode: 'legacy' },
    supportedProtocolVersions: [protocolVersion],
  };
}

/**
 * True for the expected HTTP rejection of the connect-time `server/discover` version
 * probe: servers that don't speak 2026-07-28 answer the probe POST with a 4xx
 * (typically 400 "no valid session ID", 404, or 405), the transport surfaces it via
 * `onerror`, and the SDK then falls back to the legacy `initialize` handshake on the
 * same connection. 401/403 are excluded — those mean the server wants authentication,
 * which the negotiation reports as a real error.
 *
 * Exported for unit tests.
 */
export function isExpectedProbeRejection(error: unknown): error is SdkHttpError {
  if (!(error instanceof SdkHttpError)) return false;
  const { status } = error;
  return status >= 400 && status < 500 && status !== 401 && status !== 403;
}

/** Accepts any result: `requestVerbatim` returns what the server sent, not what this passes. */
const ANY_RESULT_SCHEMA: StandardSchemaV1<unknown, unknown> = {
  '~standard': { version: 1, vendor: 'mcpc', validate: (value: unknown) => ({ value }) },
};

/**
 * Request option carrying the async context of the code that made the request. What the
 * server sends back arrives in the context of whatever reads the transport, which over stdio
 * is that of connect(): without this, an `input_required` answer could not be traced to the
 * command it belongs to. The SDK passes options through untouched.
 */
const CALLER_CONTEXT = Symbol('mcpc.callerContext');
type CallerContext = ReturnType<typeof AsyncLocalStorage.snapshot>;
type McpcRequestOptions = { timeout: number; [CALLER_CONTEXT]?: CallerContext };

/**
 * The SDK client with hooks on what it receives, through its documented subclass seams.
 *
 * `_onresponse` sees every response before the SDK decodes it, and delegates each one to the
 * base class, rewritten or not:
 *
 * - The Tasks extension shim: a `tools/call` a 2026-07-28 server answers with a task
 *   (`resultType: "task"`) is rewritten — see tasks-result-shim.ts.
 * - `requestVerbatim()`: the result is taken out exactly as received.
 *
 * `_resolveNonCompleteResult` and `_wrapHandler` serve elicitation, see there.
 */
class ResponseHookClient extends SDKClient {
  /** Requests whose result is wanted verbatim, by JSON-RPC message ID. */
  private readonly verbatim = new Map<number, { answer?: { result: unknown } }>();

  constructor(
    private readonly shim: CreatedTaskShim,
    private readonly elicitationHandler: ElicitationHandler | undefined,
    ...args: ConstructorParameters<typeof SDKClient>
  ) {
    super(...args);
  }

  /** What this client tells servers it can do, the extensions the SDK runs included. */
  get declaredCapabilities(): ClientCapabilities {
    return (this as unknown as { _capabilities: ClientCapabilities })._capabilities;
  }

  /**
   * Send a request and return its `result` untouched. The SDK would strip `resultType`,
   * reject result types it does not know and results that break the method's schema, and
   * try to fulfil `input_required` answers — all of which a caller of the raw protocol
   * wants to see instead. JSON-RPC errors, timeouts and transport failures are thrown as
   * for any other request, and the SDK still refuses core methods the negotiated protocol
   * version does not have.
   *
   * `_requestMessageId` is an SDK internal: the ID its next request gets, which `request()`
   * takes synchronously. mcp-client-request.test.ts drives the real SDK client and fails if
   * a later version changes that (this then degrades to the SDK's decoded result).
   */
  async requestVerbatim(
    request: { method: string; params?: Record<string, unknown> },
    options: RequestOptions
  ): Promise<unknown> {
    const id = (this as unknown as { _requestMessageId: number })._requestMessageId;
    const entry: { answer?: { result: unknown } } = {};
    this.verbatim.set(id, entry);
    try {
      return await this.request(request, ANY_RESULT_SCHEMA, options);
    } catch (error) {
      if (entry.answer) return entry.answer.result;
      throw error;
    } finally {
      this.verbatim.delete(id);
    }
  }

  protected override _onresponse(response: JSONRPCResponse): void {
    const entry = this.verbatim.get(Number(response.id));
    if (entry && 'result' in response) {
      entry.answer = { result: response.result };
      // Settle the SDK's own bookkeeping with an error, the one outcome that skips result
      // decoding; requestVerbatim() sees the captured answer and discards it.
      super._onresponse({
        jsonrpc: '2.0',
        id: response.id,
        error: { code: 0, message: 'Result captured verbatim' },
      });
      return;
    }
    super._onresponse(this.shim.rewriteResponse(response));
  }

  /**
   * An `input_required` answer (2026-07-28). The SDK has the registered handlers answer it and
   * repeats the request; this adds the bounds of an InputFlow, in the context of the caller.
   */
  protected override _resolveNonCompleteResult(
    ...[decoded, flow]: Parameters<SDKClient['_resolveNonCompleteResult']>
  ): Promise<unknown> {
    const { elicitationHandler } = this;
    if (!elicitationHandler) return super._resolveNonCompleteResult(decoded, flow);

    const options = flow.options as McpcRequestOptions | undefined;
    const input = new InputFlow(elicitationHandler, {
      timeoutMillis: options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MILLIS,
    });
    const resolve = (): Promise<unknown> =>
      runInFlow(input, () =>
        super._resolveNonCompleteResult(decoded, {
          ...flow,
          retry: async (params, legOptions) => {
            input.noteRound();
            return flow.retry(params, legOptions);
          },
        })
      );
    const inCallerContext = options?.[CALLER_CONTEXT];
    return inCallerContext ? inCallerContext(resolve) : resolve();
  }

  /**
   * The SDK rejects an elicitation with a field type it does not know as an invalid request,
   * which fails the whole call. mcpc checks elicitations itself and declines what it cannot
   * ask, so they bypass the SDK's validation, here and by the schema of the handler.
   */
  protected override _wrapHandler(
    ...[method, handler]: Parameters<SDKClient['_wrapHandler']>
  ): ReturnType<SDKClient['_wrapHandler']> {
    return method === 'elicitation/create' ? handler : super._wrapHandler(method, handler);
  }
}

/**
 * The SDK client state its handshake fills in, which a resumed connection never gets
 * (see McpClient.restoreServerCapabilities).
 */
interface SdkClientHandshakeState {
  _serverCapabilities: ServerCapabilities | undefined;
  _listChangedConfig: ClientOptions['listChanged'];
  _setupListChangedHandlers(config: NonNullable<ClientOptions['listChanged']>): void;
}

/**
 * MCP Client wrapper class
 * Provides a convenient interface to the MCP SDK Client with error handling and logging
 * Implements IMcpClient interface for compatibility with SessionClient
 */
export class McpClient implements IMcpClient {
  private client: ResponseHookClient;
  private logger: Logger;
  private negotiatedProtocolVersion?: string;
  private mcpSessionId?: string;
  private transport?: TransportWithTermination;
  private hasConnected = false;
  private readonly requestTimeoutMillis: number;
  private cachedTools: Tool[] | null = null;
  private cachedToolsExpiresAt: number | null = null;
  private isClosing = false;
  /**
   * Whether the connection auto-negotiates the protocol version, i.e. a declined
   * `server/discover` probe falls back to the legacy `initialize` handshake instead of
   * failing. Pinned connections either skip the probe (legacy pin) or treat a declined
   * probe as a real failure (modern pin), so their errors are never rewritten.
   */
  private readonly autoNegotiates: boolean;
  /** Resource URIs subscribed on a 2026-07-28 connection (served by one listen stream). */
  private modernSubscribedUris = new Set<string>();
  /** The open `subscriptions/listen` stream backing modernSubscribedUris, if any. */
  private modernListen: McpSubscription | undefined;
  /**
   * Lifts the task a 2026-07-28 server hands back in lieu of a tool result out of the SDK
   * client's response path, which would otherwise reject it (see tasks-result-shim.ts).
   */
  private readonly tasksShim = new CreatedTaskShim();
  /** The Events extension, run by the SDK (see events.ts). */
  private readonly events = new EventsClient(() => this.getRequestOptions().timeout);

  private readonly elicitationHandler: ElicitationHandler | undefined;

  constructor(clientInfo: Implementation, options: McpClientOptions = {}) {
    this.elicitationHandler = options.elicitationHandler;
    this.logger = options.logger || createNoOpLogger();
    this.requestTimeoutMillis = options.requestTimeoutMillis ?? DEFAULT_REQUEST_TIMEOUT_MILLIS;
    this.autoNegotiates = options.protocolVersion === undefined;

    this.client = new ResponseHookClient(this.tasksShim, options.elicitationHandler, clientInfo, {
      capabilities: options.capabilities || {},
      // The SDK walks every page itself when a list call carries no cursor; align
      // its cap with mcpc's own instead of its default of 64 pages.
      listMaxPages: MAX_PAGINATION_PAGES,
      extensions: [this.events.extension],
      // InputFlow decides when an exchange has gone on for too long
      ...(options.elicitationHandler && {
        inputRequired: { maxRounds: Number.MAX_SAFE_INTEGER },
      }),
      ...options,
      // Placed after the spread so a caller-supplied versionNegotiation never
      // overrides the protocolVersion pin (or the default auto negotiation).
      ...resolveVersionOptions(options.protocolVersion, options.stdioTransport),
    });

    const { elicitationHandler } = options;
    if (elicitationHandler) {
      // Serves both eras: requests from the server up to 2025-11-25, and the entries of an
      // `input_required` answer, which the SDK hands to the same handler, on 2026-07-28.
      const anyParams = { params: passthroughSchema<Record<string, unknown>>() };
      this.client.setRequestHandler('elicitation/create', anyParams, async (params, ctx) => {
        const { signal } = ctx.mcpReq;
        const answer = await (getCurrentFlow()?.answer(params, signal) ??
          elicitationHandler({ params, signal }));
        return answer === 'unattended' ? { action: 'decline' } : { ...answer };
      });
    }

    // Set up error handling
    this.client.onerror = (error) => {
      this.events.noteError(error);
      // Ignore abort errors - these occur when connection is closed intentionally
      if (isShutdownError(error)) {
        this.logger.debug('Client aborted (expected during close)');
        return;
      }
      // Don't duplicate logging of errors on initial connection
      this.logger.log(this.hasConnected ? 'error' : 'debug', 'Client error:', error);
    };
  }

  /**
   * Request options applied to every SDK call. Always carries an explicit
   * timeout (DEFAULT_REQUEST_TIMEOUT_MILLIS unless overridden) so requests never
   * fall back to the SDK's own default.
   */
  private getRequestOptions(): McpcRequestOptions {
    return {
      timeout: getScopedRequestTimeout() ?? this.requestTimeoutMillis,
      ...(this.elicitationHandler && { [CALLER_CONTEXT]: AsyncLocalStorage.snapshot() }),
    };
  }

  /** The timeout of the requests that set none themselves (`--timeout` overrides it). */
  getDefaultRequestTimeoutMillis(): number {
    return this.requestTimeoutMillis;
  }

  /**
   * Connect to an MCP server using the provided transport
   */
  async connect(transport: Transport): Promise<void> {
    try {
      this.logger.debug('Connecting to MCP server...');

      // Store transport for later use (e.g., terminateSession on close)
      this.transport = transport;

      // Set up transport error handlers
      transport.onerror = (error) => {
        // Ignore abort errors - these occur when connection is closed intentionally
        if (isShutdownError(error)) {
          this.logger.debug('Transport aborted (expected during close)');
          return;
        }
        // A 4xx answer to the connect-time server/discover probe is how servers
        // without 2026-07-28 support decline it — the SDK falls back to the legacy
        // initialize handshake, so don't log it as a transport error.
        if (!this.hasConnected && this.autoNegotiates && isExpectedProbeRejection(error)) {
          this.logger.debug(
            `Server declined the server/discover version probe (HTTP ${error.status}), ` +
              'falling back to the legacy initialize handshake'
          );
          return;
        }
        // Don't duplicate logging of errors on initial connection
        this.logger.log(this.hasConnected ? 'error' : 'debug', 'Transport error:', error);
      };

      transport.onclose = () => {
        this.logger.debug('Transport closed');
      };

      await this.client.connect(transport);

      this.hasConnected = true;

      // Capture the negotiated protocol version (the client knows it for both eras;
      // fall back to the transport for safety).
      const transportWithVersion = transport as TransportWithProtocolVersion;
      const negotiatedVersion =
        this.client.getNegotiatedProtocolVersion() ?? transportWithVersion.protocolVersion;
      if (negotiatedVersion) {
        this.negotiatedProtocolVersion = negotiatedVersion;
        this.logger.debug(
          `Negotiated protocol version: ${this.negotiatedProtocolVersion} (${this.getProtocolEra() ?? 'unknown'} era)`
        );
      }

      // Capture MCP session ID from transport if available (for session resumption)
      // StreamableHTTPClientTransport exposes sessionId after initialization
      if (transport.sessionId) {
        this.mcpSessionId = transport.sessionId;
        this.logger.debug(`MCP session ID: ${this.mcpSessionId}`);
      }

      // On 2026-07-28 connections the SDK auto-opens a subscriptions/listen stream for
      // the configured listChanged handlers, but never re-opens it after a drop —
      // without this watch, list-change notifications would silently stop.
      this.watchListChangedStream(this.client.autoOpenedSubscription);

      const serverVersion = this.client.getServerVersion();
      const serverCapabilities = this.client.getServerCapabilities();

      this.logger.debug(
        `Connected to ${serverVersion?.name || 'unknown'} v${serverVersion?.version || 'unknown'}`
      );
      this.logger.debug('Server capabilities:', serverCapabilities);
    } catch (error) {
      this.logger.debug('Failed to connect:', error);
      throw new NetworkError(
        `Failed to connect to MCP server: ${getRootCauseMessage(error as Error)}`,
        {
          originalError: error,
        }
      );
    }
  }

  /**
   * Close the connection to the server
   * For HTTP transport, sends DELETE request to terminate session before closing,
   * unless `terminateSession` is false — for a client that no longer owns the
   * server-side session (another process has taken it over) and must not end it.
   */
  async close(options?: { terminateSession?: boolean }): Promise<void> {
    this.logger.debug('Closing connection...');
    this.isClosing = true;
    const terminateSession = options?.terminateSession ?? true;

    try {
      // Tear down the listen stream first on 2026-07-28 connections so its
      // closed promise resolves 'local' and no re-listen is attempted.
      if (this.modernListen) {
        const listen = this.modernListen;
        this.modernListen = undefined;
        await listen.close().catch((error) => {
          this.logger.debug('Error closing listen stream (ignored):', error);
        });
      }
      // For HTTP transport, terminate the session first (sends HTTP DELETE)
      // This is separate from close() in the SDK - terminateSession() sends the DELETE,
      // while close() just cleans up the client without notifying the server
      if (terminateSession && this.transport?.terminateSession) {
        this.logger.debug('Terminating session (sending DELETE)...');
        try {
          await Promise.race([
            this.transport.terminateSession(),
            new Promise<void>((resolve) => setTimeout(resolve, 2000)),
          ]);
          this.logger.debug('Session terminated');
        } catch (error) {
          this.logger.debug('Error terminating session:', error);
        }
      }

      // Now close the client. Stdio transports need a longer budget: the SDK's
      // close() escalates close-stdin → wait → SIGTERM → wait → SIGKILL (~4.5s
      // worst case), and abandoning it early would orphan the child server
      // process. HTTP transports have nothing to kill, so they get a short one.
      const isHttp = typeof this.transport?.terminateSession === 'function';
      const closeBudgetMillis = isHttp ? 1000 : 6000;
      await Promise.race([
        this.client.close(),
        new Promise<void>((resolve) => setTimeout(resolve, closeBudgetMillis)),
      ]);
      this.logger.debug('Connection closed');
    } catch (error) {
      this.logger.debug('Error during close (ignored):', error);
    }
  }

  /**
   * Get all server information in a single call
   * Returns a Promise for interface compatibility with SessionClient
   *
   * Era-neutral by construction (see ServerDetails): the fields common to
   * `InitializeResult` and `DiscoverResult` come from the SDK's accessors, which are
   * populated by whichever handshake ran, and the discover-only `supportedVersions` /
   * `_meta` are read off the `server/discover` result on modern connections.
   *
   * 2026-07-28 moved the server identity out of the handshake into a `_meta` key that
   * servers SHOULD stamp on every response, so the latest discover result is the freshest
   * identity we hold: a modern connection reads `serverInfo` from there, and only falls
   * back to the SDK accessor (frozen at connect) when the server sent none. Both fields
   * then come from the same snapshot — `ping` re-runs `server/discover` on modern
   * connections, which refreshes `_meta` but not the accessor.
   */
  getServerDetails(): Promise<ServerDetails> {
    const details: ServerDetails = {};
    const capabilities = this.client.getServerCapabilities();
    const instructions = this.client.getInstructions();
    // Undefined on legacy connections — there is no DiscoverResult on that path.
    const discovered = this.client.getDiscoverResult();
    const serverInfo = discovered?._meta?.[SERVER_INFO_META_KEY] ?? this.client.getServerVersion();

    if (this.negotiatedProtocolVersion) details.protocolVersion = this.negotiatedProtocolVersion;
    if (discovered?.supportedVersions) details.supportedVersions = discovered.supportedVersions;
    if (capabilities) details.capabilities = capabilities;
    if (serverInfo) details.serverInfo = serverInfo;
    if (instructions) details.instructions = instructions;
    if (discovered?._meta) details._meta = discovered._meta;
    details.connectionMode = this.deriveConnectionMode();
    const transport = this.deriveTransportKind();
    if (transport) details.transport = transport;
    details.clientCapabilities = this.client.declaredCapabilities;

    return Promise.resolve(details);
  }

  /**
   * Give the SDK client the server capabilities of a resumed server-side session.
   *
   * Resuming by MCP session ID skips the handshake, so the SDK client never learns the
   * server's capabilities. Its list methods then return an empty list without sending a
   * request, it registers no list-changed handlers, and tool output schemas go
   * unchecked because no `tools/list` result is ever cached (#484). The bridge passes
   * the capabilities persisted by the connect that ran the handshake. Over Streamable
   * HTTP the handlers receive nothing until `openNotificationStream()` is called too.
   *
   * The SDK has no public way to resume with known capabilities, so this sets the field
   * the handshake would have set and registers the handlers it would have registered.
   * Both are internals of the pinned SDK version; `test/unit/core/resume-capabilities.test.ts`
   * runs against the real SDK client and fails if they change.
   */
  restoreServerCapabilities(capabilities: ServerCapabilities | undefined): void {
    if (!capabilities || this.client.getServerCapabilities() !== undefined) return;
    const sdkClient = this.client as unknown as SdkClientHandshakeState;
    sdkClient._serverCapabilities = capabilities;
    if (sdkClient._listChangedConfig) {
      sdkClient._setupListChangedHandlers(sdkClient._listChangedConfig);
    }
    this.logger.debug('Restored server capabilities of the resumed session:', capabilities);
  }

  /**
   * Open the stream a resumed Streamable HTTP session receives server notifications on.
   *
   * The SDK transport opens its standalone SSE stream (`GET` on the MCP endpoint) when the
   * client sends `notifications/initialized`. Resuming by MCP session ID skips the
   * handshake, so that never happens: list-changed and `resources/updated` notifications
   * would be lost for the rest of the connection, leaving the tools cache and every
   * resource-to-file sync stale. `resumeStream('')` is the transport's public way to open
   * the same stream; an empty event ID sends no `Last-Event-ID`.
   *
   * No-op on stdio. A server without the stream answers 405, which the SDK accepts
   * silently; any other failure is logged and left alone, as it is after a handshake.
   */
  async openNotificationStream(): Promise<void> {
    if (typeof this.transport?.resumeStream !== 'function') return;
    try {
      await this.transport.resumeStream('');
      this.logger.debug('Opened the notification stream of the resumed session');
    } catch (error) {
      this.logger.warn('Could not open the notification stream of the resumed session:', error);
    }
  }

  /**
   * Protocol era of the connection: 'modern' for 2026-07-28+ (negotiated via
   * server/discover), 'legacy' for the 2025-era initialize handshake.
   * A resumed HTTP session skips the handshake, so the SDK client never learns
   * the era; derive it from the restored protocol version instead.
   */
  getProtocolEra(): ProtocolEra | undefined {
    const sdkEra = this.client.getProtocolEra();
    if (sdkEra) return sdkEra;
    if (this.negotiatedProtocolVersion) {
      return isModernProtocolVersion(this.negotiatedProtocolVersion) ? 'modern' : 'legacy';
    }
    return undefined;
  }

  /**
   * Get the MCP session ID assigned by the server (if any)
   * This can be used for session resumption after bridge restart
   */
  getMcpSessionId(): string | undefined {
    return this.mcpSessionId;
  }

  /**
   * Derive whether this connection carries server-side session state.
   * stdio transports are persistent local processes (always stateful). Streamable HTTP is
   * stateful/resumable when the server assigned a session id, otherwise stateless (the
   * 2026-07-28 model where any request may hit any server instance).
   */
  private deriveConnectionMode(): ConnectionMode {
    if (!this.hasConnected) return 'unknown';
    if (this.deriveTransportKind() !== 'streamable-http') return 'stateful';
    return this.mcpSessionId ? 'stateful' : 'stateless';
  }

  /**
   * Derive which transport carries this connection (undefined before the first connect).
   * Only the Streamable HTTP transport exposes terminateSession() (it sends an HTTP DELETE);
   * its absence indicates a stdio transport. The method exists on the HTTP transport
   * regardless of whether a session id was issued, so it reliably distinguishes the two.
   */
  private deriveTransportKind(): TransportKind | undefined {
    if (!this.hasConnected) return undefined;
    return typeof this.transport?.terminateSession === 'function' ? 'streamable-http' : 'stdio';
  }

  /**
   * Send `server/discover` and return the server's advertisement verbatim: every protocol
   * version it supports, its capabilities, its instructions, and the `_meta` that carries
   * its identity. Unlike `getServerDetails()` (which reports what the connection settled
   * on, from the handshake snapshot) this is a live request answered right now.
   *
   * 2026-07-28 introduced the method, so legacy connections have nothing to send — the
   * `initialize` result is their equivalent. Refuse there instead of silently reporting
   * handshake data as if the server had answered a discover request.
   */
  async discover(): Promise<DiscoverResult> {
    if (this.getProtocolEra() !== 'modern') {
      throw new ServerError(discoverUnavailableMessage(this.negotiatedProtocolVersion));
    }
    try {
      this.logger.debug('Sending server/discover...');
      const result = await this.client.discover(this.getRequestOptions());
      this.logger.debug('server/discover successful');
      return result;
    } catch (error) {
      this.logger.error('server/discover failed:', error);
      throw new ServerError(`server/discover failed: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Send any JSON-RPC request and return the server's `result` exactly as received.
   * Refuses the methods listed in raw-request.ts — the CLI checks first and reports the
   * same reason; this is the backstop for direct IPC callers.
   */
  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const refusal = refusedRequestReason(method);
    if (refusal) throw new ClientError(refusal);
    try {
      this.logger.debug(`Sending raw request: ${method}`);
      return await this.client.requestVerbatim(
        { method, ...(params && { params }) },
        this.getRequestOptions()
      );
    } catch (error) {
      this.logger.error(`Raw request ${method} failed:`, error);
      // The method stays out of the message, which the bridge scans for signs of a rejected
      // login or an expired session: a name like "acme/unauthorized" must not look like one.
      const rpcError = this.jsonRpcErrorOf(error);
      if (rpcError) {
        throw new RpcError(
          `Request failed: ${rpcError.message} (JSON-RPC error ${rpcError.code})`,
          rpcError,
          { originalError: error }
        );
      }
      throw new ServerError(`Request failed: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * The JSON-RPC error behind a failed request, if the server answered with one.
   *
   * 2026-07-28 servers send JSON-RPC errors with a matching HTTP status, notably 404 for an
   * unknown method, but SDK 2.6.0 decodes the body of a 400 only and reports the rest as
   * plain HTTP errors. HTTP 401 and 403 stay HTTP errors, since the bridge recognizes a
   * rejected login by them, and so does everything on older connections, where 404 means
   * the session has expired.
   */
  jsonRpcErrorOf(error: unknown): JsonRpcErrorObject | undefined {
    let source: unknown;
    if (error instanceof ProtocolError) {
      source = error;
    } else if (
      error instanceof SdkHttpError &&
      this.getProtocolEra() === 'modern' &&
      error.status !== 401 &&
      error.status !== 403
    ) {
      try {
        source = (JSON.parse(String(error.data.text)) as { error?: unknown }).error;
      } catch {
        return undefined; // not a JSON body
      }
    }
    const { code, message, data } = (source ?? {}) as Partial<JsonRpcErrorObject>;
    if (typeof code !== 'number' || typeof message !== 'string') return undefined;
    return { code, message, ...(data !== undefined && { data }) };
  }

  /**
   * Ping the server.
   * The `ping` method was removed in protocol 2026-07-28, so on modern connections the
   * liveness probe is a `server/discover` request instead (same round-trip semantics).
   */
  async ping(): Promise<void> {
    try {
      if (this.getProtocolEra() === 'modern') {
        this.logger.debug('Sending server/discover (2026-07-28 liveness probe)...');
        await this.client.discover(this.getRequestOptions());
      } else {
        this.logger.debug('Sending ping...');
        await this.client.ping(this.getRequestOptions());
      }
      this.logger.debug('Ping successful');
    } catch (error) {
      this.logger.error('Ping failed:', error);
      throw new NetworkError(`Ping failed: ${(error as Error).message}`, { originalError: error });
    }
  }

  /**
   * List available tools (single page).
   * `refresh` forces a wire request, bypassing the SDK's own response cache.
   */
  async listTools(cursor?: string, refresh?: boolean): Promise<ListToolsResult> {
    try {
      this.logger.debug('Listing tools...', cursor ? { cursor } : {});
      const result = await this.client.listTools(
        { cursor },
        { ...this.getRequestOptions(), ...(refresh && { cacheMode: 'refresh' as const }) }
      );
      this.logger.debug(`Found ${result.tools.length} tools`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list tools:', error);
      throw new ServerError(`Failed to list tools: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * List all available tools across all pages.
   * Returns cached tools if available; use refreshCache to bypass cache.
   */
  async listAllTools(options?: { refreshCache?: boolean }): Promise<ListToolsResult> {
    if (!options?.refreshCache && this.cachedTools && !this.isToolsCacheExpired()) {
      return { tools: this.cachedTools };
    }

    let firstPage: ListToolsResult | undefined;
    const allTools: Tool[] = await fetchAllPages(
      async (cursor) => {
        const page = await this.listTools(cursor, options?.refreshCache);
        firstPage ??= page;
        return page;
      },
      (page) => page.tools
    );

    this.cachedTools = allTools;
    this.cachedToolsExpiresAt = this.deriveToolsCacheExpiry(firstPage);
    return { tools: allTools };
  }

  /**
   * When the cached tools list goes stale, as an absolute timestamp (`null` = never).
   *
   * A 2026-07-28 server MAY attach the `ttlMs` cache hint to `tools/list` (SEP-2549);
   * it wins when present, clamped to the same 24h ceiling the SDK applies, with `0`
   * meaning "immediately stale". Without a hint, stateless connections fall back to a
   * fixed window (they may not push `tools/list_changed`, so the cache would otherwise go
   * stale silently) and stateful connections keep no expiry at all — notification-driven
   * and explicit invalidation drive those.
   *
   * The companion `cacheScope` hint needs no handling: every cache here lives inside one
   * bridge process serving exactly one session, i.e. one authorization context, so a
   * `private` result is never shared with another principal.
   */
  private deriveToolsCacheExpiry(firstPage: ListToolsResult | undefined): number | null {
    // Typed `unknown` — the hint rides the result's loose passthrough fields.
    const ttlMillis = firstPage?.ttlMs;
    if (typeof ttlMillis === 'number') {
      return Date.now() + Math.min(Math.max(0, ttlMillis), MAX_CACHE_TTL_MS);
    }
    return this.deriveConnectionMode() === 'stateless'
      ? Date.now() + STATELESS_TOOLS_CACHE_TTL_MILLIS
      : null;
  }

  private isToolsCacheExpired(): boolean {
    return this.cachedToolsExpiresAt !== null && Date.now() >= this.cachedToolsExpiresAt;
  }

  /**
   * Get the cached tools list synchronously (returns null if not yet populated).
   */
  getCachedTools(): Tool[] | null {
    return this.cachedTools;
  }

  /**
   * Invalidate the cached tools list, forcing the next listAllTools call to re-fetch.
   */
  invalidateToolsCache(): void {
    this.cachedTools = null;
    this.cachedToolsExpiresAt = null;
  }

  /**
   * Call a tool and return its result.
   *
   * A 2026-07-28 server that declares the Tasks extension may answer with a task handle
   * instead of the result (task creation is the server's call, not the client's). The
   * caller asked for the result, so that case is followed to its end here: the task is
   * polled until it finishes and its result is returned, exactly as if the call had been
   * synchronous. `onUpdate` observes the task's progress along the way, so the bridge can
   * record a task it did not ask for.
   */
  async callTool(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>,
    onUpdate?: (update: TaskUpdate) => void
  ): Promise<CallToolResult> {
    try {
      this.logger.debug(`Calling tool: ${name}`, { argumentKeys: Object.keys(args ?? {}) });
      const result = await this.sendToolCall(name, args, meta);
      const created = this.takeCreatedTask(result);
      if (!created) {
        this.logger.debug(`Tool ${name} completed`);
        return result;
      }
      this.logger.debug(`Tool ${name} runs as task ${created.taskId}, waiting for it to finish`);
      onUpdate?.(taskToUpdate(created));
      return await this.followCreatedTask(created, onUpdate);
    } catch (error) {
      // Task outcomes (failed, cancelled, waiting for input) are reported in their own
      // words; only transport and protocol failures get the generic wrapper.
      if (error instanceof ServerError) throw error;
      this.logger.error(`Failed to call tool ${name}:`, error);
      throw new ServerError(`Failed to call tool ${name}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /** Issue a plain `tools/call` through the SDK client (output-schema checks and all). */
  private async sendToolCall(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<CallToolResult> {
    const callParams: {
      name: string;
      arguments: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    } = {
      name,
      arguments: args || {},
    };
    if (meta) {
      callParams._meta = meta;
    }
    return this.client.callTool(callParams, this.getRequestOptions());
  }

  /**
   * List available resources
   */
  async listResources(cursor?: string): Promise<ListResourcesResult> {
    try {
      this.logger.debug('Listing resources...', cursor ? { cursor } : {});
      const result = await this.client.listResources({ cursor }, this.getRequestOptions());
      this.logger.debug(`Found ${result.resources.length} resources`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list resources:', error);
      throw new ServerError(`Failed to list resources: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * List available resource templates
   */
  async listResourceTemplates(cursor?: string): Promise<ListResourceTemplatesResult> {
    try {
      this.logger.debug('Listing resource templates...', cursor ? { cursor } : {});
      const result = await this.client.listResourceTemplates({ cursor }, this.getRequestOptions());
      this.logger.debug(`Found ${result.resourceTemplates.length} resource templates`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list resource templates:', error);
      throw new ServerError(`Failed to list resource templates: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Read a resource
   */
  async readResource(uri: string): Promise<ReadResourceResult> {
    try {
      this.logger.debug(`Reading resource: ${uri}`);
      const result = await this.client.readResource({ uri }, this.getRequestOptions());
      this.logger.debug(`Resource ${uri} read successfully`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to read resource ${uri}:`, error);
      throw new ServerError(`Failed to read resource ${uri}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Subscribe to resource updates.
   * On 2025-era connections this issues `resources/subscribe`; protocol 2026-07-28 replaced
   * that with a `subscriptions/listen` stream, so on modern connections one listen stream
   * is maintained carrying all subscribed URIs (re-opened whenever the set changes).
   */
  async subscribeResource(uri: string): Promise<void> {
    try {
      this.logger.debug(`Subscribing to resource: ${uri}`);
      if (this.getProtocolEra() === 'modern') {
        this.modernSubscribedUris.add(uri);
        try {
          await this.reopenModernListen();
        } catch (error) {
          // Roll back so re-listen attempts don't keep requesting the rejected URI,
          // and restore the stream for any previously honored subscriptions.
          this.modernSubscribedUris.delete(uri);
          if (this.modernSubscribedUris.size > 0) {
            await this.reopenModernListen().catch((reopenError) => {
              this.logger.warn('Failed to restore listen stream after rollback:', reopenError);
            });
          }
          throw error;
        }
      } else {
        await this.client.subscribeResource({ uri }, this.getRequestOptions());
      }
      this.logger.debug(`Subscribed to resource ${uri}`);
    } catch (error) {
      this.logger.error(`Failed to subscribe to resource ${uri}:`, error);
      throw new ServerError(`Failed to subscribe to resource ${uri}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Unsubscribe from resource updates (see subscribeResource for the per-era mechanics)
   */
  async unsubscribeResource(uri: string): Promise<void> {
    try {
      this.logger.debug(`Unsubscribing from resource: ${uri}`);
      if (this.getProtocolEra() === 'modern') {
        this.modernSubscribedUris.delete(uri);
        await this.reopenModernListen();
      } else {
        await this.client.unsubscribeResource({ uri }, this.getRequestOptions());
      }
      this.logger.debug(`Unsubscribed from resource ${uri}`);
    } catch (error) {
      this.logger.error(`Failed to unsubscribe from resource ${uri}:`, error);
      throw new ServerError(
        `Failed to unsubscribe from resource ${uri}: ${(error as Error).message}`,
        { originalError: error }
      );
    }
  }

  /**
   * (Re-)open the `subscriptions/listen` stream so it carries exactly the current
   * modernSubscribedUris set. Notifications delivered on the stream dispatch to the
   * handlers registered via setNotificationHandler, same as 2025-era unsolicited ones.
   */
  private async reopenModernListen(): Promise<void> {
    const previous = this.modernListen;
    this.modernListen = undefined;
    if (previous) {
      await previous.close().catch((error) => {
        this.logger.debug('Error closing previous listen stream (ignored):', error);
      });
    }
    if (this.modernSubscribedUris.size === 0 || this.isClosing) return;

    const subscription = await this.client.listen(
      { resourceSubscriptions: [...this.modernSubscribedUris] },
      this.getRequestOptions()
    );

    // The listen acknowledgment is the 2026-07-28 signal for subscription support
    // (there is no resources.subscribe capability flag anymore) — fail loudly when
    // the server did not agree to deliver updates for a requested URI.
    const honoredUris = new Set(subscription.honoredFilter.resourceSubscriptions ?? []);
    const unhonoredUris = [...this.modernSubscribedUris].filter((uri) => !honoredUris.has(uri));
    if (unhonoredUris.length > 0) {
      await subscription.close().catch((error) => {
        this.logger.debug('Error closing unhonored listen stream (ignored):', error);
      });
      throw new ServerError(
        `Server does not support subscriptions for ${unhonoredUris.join(', ')} ` +
          `(not honored in the subscriptions/listen acknowledgment)`
      );
    }

    this.modernListen = subscription;

    // Re-listen only on unexpected drops; 'local' and 'graceful' closes are deliberate.
    void subscription.closed.then((reason) => {
      if (reason !== 'remote' || this.modernListen !== subscription || this.isClosing) return;
      this.modernListen = undefined;
      void this.relistenWithBackoff('Resource subscription', async () => {
        // Another subscribe/unsubscribe may have rebuilt the stream while we backed
        // off, or dropped the last URI — either way there is nothing left to retry.
        if (this.modernListen || this.modernSubscribedUris.size === 0) return;
        await this.reopenModernListen();
      });
    });
  }

  /**
   * Re-open the listChanged `subscriptions/listen` stream when it drops unexpectedly
   * (2026-07-28 connections). Notifications on the new stream dispatch to the handlers
   * the SDK registered at connect, so delivery resumes transparently.
   */
  private watchListChangedStream(subscription: McpSubscription | undefined): void {
    if (!subscription) return;
    void subscription.closed.then((reason) => {
      if (reason !== 'remote' || this.isClosing) return;
      void this.relistenWithBackoff('listChanged', () =>
        this.reopenListChanged(subscription.honoredFilter)
      );
    });
  }

  /** Re-open the listChanged stream with the same filter and keep watching the new one. */
  private async reopenListChanged(filter: SubscriptionFilter): Promise<void> {
    const subscription = await this.client.listen(filter, this.getRequestOptions());
    this.watchListChangedStream(subscription);
  }

  /**
   * Retry `reopen` until it succeeds, backing off 1s → 30s. Retries indefinitely
   * (until close): a bridge session may outlive any outage, and giving up would
   * silently stop delivering notifications for the rest of its life.
   */
  private async relistenWithBackoff(label: string, reopen: () => Promise<void>): Promise<void> {
    let delayMillis = RELISTEN_INITIAL_DELAY_MILLIS;
    while (!this.isClosing) {
      await new Promise((resolve) => setTimeout(resolve, delayMillis));
      try {
        await reopen();
        this.logger.debug(`${label} listen stream re-established`);
        return;
      } catch (error) {
        delayMillis = Math.min(delayMillis * 2, RELISTEN_MAX_DELAY_MILLIS);
        this.logger.debug(`${label} re-listen failed, retrying in ${delayMillis}ms:`, error);
      }
    }
  }

  /**
   * Settings the server declared for the Skills extension, or `undefined` when it did
   * not declare the extension at all. An empty object means "supported, no optional
   * features", which is why presence and content are distinguished here.
   */
  private getSkillsExtension(): Record<string, unknown> | undefined {
    const capabilities = this.client.getServerCapabilities() as
      { extensions?: Record<string, unknown> } | undefined;
    const declared = capabilities?.extensions?.[SKILLS_EXTENSION_KEY];
    if (declared === undefined) return undefined;
    return typeof declared === 'object' && declared !== null
      ? (declared as Record<string, unknown>)
      : {};
  }

  /**
   * Refuse skill traffic the server has not promised to serve. The extension is
   * specified against 2026-07-28 and later, and a client issues `skills/list` /
   * `skills/get` only after observing the server's declaration — so both conditions are
   * checked here rather than discovered as a "method not found" round trip.
   *
   * Called *outside* the try blocks below, so the message reaches the user as-is instead
   * of nested in a "Failed to ..." wrapper.
   */
  private assertSkillsAvailable(): void {
    if (this.getProtocolEra() !== 'modern') {
      throw new ServerError(skillsUnavailableMessage(this.negotiatedProtocolVersion));
    }
    if (this.getSkillsExtension() === undefined) {
      throw new ServerError(skillsNotDeclaredMessage());
    }
  }

  /** As above, plus the `directoryRead` setting `resources/directory/read` is gated on. */
  private assertDirectoryReadAvailable(): void {
    this.assertSkillsAvailable();
    if (this.getSkillsExtension()?.directoryRead !== true) {
      throw new ServerError(directoryReadUnavailableMessage());
    }
  }

  /**
   * List the skills the server serves (`skills/list`).
   *
   * Each entry is a complete manifest — frontmatter plus every file with its digest and
   * size — so a caller never has to follow up with `skills/get` to complete an entry.
   * The listing MAY be empty or partial: that is not proof the server serves no skills,
   * and a skill missing from it is still retrievable by URI.
   */
  async listSkills(cursor?: string): Promise<ListSkillsResult> {
    this.assertSkillsAvailable();
    try {
      this.logger.debug('Listing skills...', cursor ? { cursor } : {});
      const result = await this.client.request(
        { method: 'skills/list', ...(cursor ? { params: { cursor } } : {}) },
        ListSkillsResultSchema,
        this.getRequestOptions()
      );
      this.logger.debug(`Found ${result.skills.length} skills`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list skills:', error);
      throw new ServerError(`Failed to list skills: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /** Refuse event traffic the server has not promised to serve, as for skills above. */
  private assertEventsAvailable(): void {
    if (this.getProtocolEra() !== 'modern') {
      throw new ServerError(eventsUnavailableMessage(this.negotiatedProtocolVersion));
    }
    if (!declaredExtensionSettings(this.client.getServerCapabilities(), EVENTS_EXTENSION_KEY)) {
      throw new ServerError(eventsNotDeclaredMessage());
    }
  }

  /** List the event types the server publishes (`events/list`, all pages). */
  async listEvents(): Promise<EventDescriptor[]> {
    this.assertEventsAvailable();
    const events = await this.events.list();
    this.logger.debug(`Found ${events.length} event types`);
    return events;
  }

  /** The events that arrived since a cursor, within the request timeout or until `signal` aborts. */
  async pollEvents(
    request: EventsRequest & { wait?: boolean },
    signal?: AbortSignal
  ): Promise<PollEventsOutcome> {
    this.assertEventsAvailable();
    const outcome = await this.events.poll(request, this.getRequestOptions().timeout, signal);
    this.logger.debug(`Got ${outcome.events.length} ${request.name} events`);
    return outcome;
  }

  /** Report events as they arrive, until `signal` aborts. */
  async streamEvents(
    request: EventsRequest,
    onUpdate: (update: EventStreamUpdate) => void | Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    this.assertEventsAvailable();
    await this.events.stream(request, onUpdate, signal);
  }

  /** Have the server send events to a webhook (`events/subscribe`). */
  async subscribeEvents(request: SubscribeEventsRequest): Promise<SubscribeEventsResult> {
    this.assertEventsAvailable();
    return await this.events.subscribe(request);
  }

  /** Remove a webhook subscription (`events/unsubscribe`). */
  async unsubscribeEvents(target: WebhookTarget): Promise<void> {
    this.assertEventsAvailable();
    await this.events.unsubscribe(target);
  }

  /**
   * Get one skill's entry by the URI of its SKILL.md (`skills/get`).
   *
   * Servers answer for every skill they serve, listed or not, and return -32602 for a
   * URI that identifies no skill.
   */
  async getSkill(uri: string): Promise<GetSkillResult> {
    this.assertSkillsAvailable();
    try {
      this.logger.debug(`Getting skill: ${uri}`);
      const result = await this.client.request(
        { method: 'skills/get', params: { uri } },
        GetSkillResultSchema,
        this.getRequestOptions()
      );
      this.logger.debug(`Got skill ${result.skill.frontmatter.name}`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to get skill ${uri}:`, error);
      throw new ServerError(`Failed to get skill ${uri}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Read the direct children of a directory resource (`resources/directory/read`).
   *
   * A live observation of the server's directory tree, not an extension of any skill
   * manifest: the two can legitimately disagree when a skill changed after its entry
   * was fetched.
   */
  async readResourceDirectory(uri: string, cursor?: string): Promise<ReadResourceDirectoryResult> {
    this.assertDirectoryReadAvailable();
    try {
      this.logger.debug(`Reading directory: ${uri}`, cursor ? { cursor } : {});
      const result = await this.client.request(
        { method: 'resources/directory/read', params: { uri, ...(cursor ? { cursor } : {}) } },
        ReadResourceDirectoryResultSchema,
        this.getRequestOptions()
      );
      this.logger.debug(`Directory ${uri} has ${result.resources.length} children`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to read directory ${uri}:`, error);
      throw new ServerError(`Failed to read directory ${uri}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * List available prompts
   */
  async listPrompts(cursor?: string): Promise<ListPromptsResult> {
    try {
      this.logger.debug('Listing prompts...', cursor ? { cursor } : {});
      const result = await this.client.listPrompts({ cursor }, this.getRequestOptions());
      this.logger.debug(`Found ${result.prompts.length} prompts`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list prompts:', error);
      throw new ServerError(`Failed to list prompts: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Get a prompt
   */
  async getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult> {
    try {
      this.logger.debug(`Getting prompt: ${name}`, { argumentKeys: Object.keys(args ?? {}) });
      const result = await this.client.getPrompt(
        {
          name,
          arguments: args,
        },
        this.getRequestOptions()
      );
      this.logger.debug(`Prompt ${name} retrieved`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to get prompt ${name}:`, error);
      throw new ServerError(`Failed to get prompt ${name}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Ask the server to complete a prompt argument or resource-template variable
   * (`completion/complete`). The request and result shapes are the same in every
   * protocol era; what differs is only whether the server declared the `completions`
   * capability, which the spec requires before the method may be called. That check
   * runs outside the try block so its message reaches the user unwrapped.
   */
  async complete(params: CompleteRequestParams): Promise<CompleteResult> {
    if (this.client.getServerCapabilities()?.completions === undefined) {
      throw new ServerError(completionsNotDeclaredMessage());
    }
    const refLabel =
      params.ref.type === 'ref/prompt' ? `prompt ${params.ref.name}` : `resource ${params.ref.uri}`;
    try {
      this.logger.debug(`Completing argument ${params.argument.name} of ${refLabel}`, {
        contextKeys: Object.keys(params.context?.arguments ?? {}),
      });
      const result = await this.client.complete(params, this.getRequestOptions());
      this.logger.debug(`Got ${result.completion.values.length} completion values`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to complete argument ${params.argument.name}:`, error);
      throw new ServerError(
        `Failed to complete argument ${params.argument.name} of ${refLabel}: ${(error as Error).message}`,
        { originalError: error }
      );
    }
  }

  /**
   * Set the logging level on the server.
   * Protocol 2026-07-28 removed `logging/setLevel` (log level is per-request `_meta` there),
   * so this only works on 2025-era connections.
   */
  async setLoggingLevel(level: LoggingLevel): Promise<void> {
    if (this.getProtocolEra() === 'modern') {
      throw new ServerError(
        `logging/setLevel was removed in MCP ${this.negotiatedProtocolVersion}; ` +
          `this server no longer supports a session-wide log level. ` +
          `Use --verbose for client-side logging instead`
      );
    }
    try {
      this.logger.debug(`Setting log level to: ${level}`);
      await this.client.setLoggingLevel(level, this.getRequestOptions());
      this.logger.debug('Log level set successfully');
    } catch (error) {
      this.logger.error(`Failed to set log level:`, error);
      throw new ServerError(`Failed to set log level: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  // -----------------------------------------------------------------------------------
  // Tasks
  //
  // One command surface, two dialects. On 2025-11-25 connections tasks are the core
  // protocol's experimental feature: the client asks for one with `task: {}` on
  // `tools/call`, polls `tasks/get`, fetches the tool result with `tasks/result`, and the
  // server lists them with `tasks/list`. On 2026-07-28 connections they are the
  // `io.modelcontextprotocol/tasks` extension (SEP-2663): the client declares it on every
  // request, the *server* decides per call whether to answer `tools/call` with a task
  // handle, `tasks/get` inlines the result once the task completes, cancellation is a
  // cooperative acknowledgement, and there is no listing — a client follows the tasks it
  // created (the bridge keeps that record for `tasks-list`).
  //
  // The v2 SDK (2.6.0) has no client API for the former, and only an experimental one for
  // the latter (`client/ext/tasks`), which mcpc does not use yet. It kept the 2025 wire
  // schemas as importable vocabulary, and without that extension it knows just enough to let `tasks/get`
  // and `tasks/cancel` through its outbound era gate (when issued with an explicit result
  // schema) and to set the `Mcp-Name` routing header on them. So every task request goes
  // through `client.request()` — legacy ones with the SDK's own 2025 schemas, extension
  // ones with `tasks-schema.ts` — and the one thing the SDK still rejects, a `tools/call`
  // answered with `resultType: "task"`, is caught before it decodes it
  // (`tasks-result-shim.ts` explains how). Adopting the SDK's extension API
  // is a change to this section and that shim only.
  //
  // A task that needs input (`inputRequests`) gets the answers with `tasks/update`, but only
  // to elicitations and only in a session connected with --elicit. mcpc has no LLM to answer
  // sampling with, and nobody may be attached to answer a detached task: then the task is
  // reported as waiting and left on the server, where `tasks-result` can still answer it.
  // -----------------------------------------------------------------------------------

  /**
   * Settings the server declared for the Tasks extension, or `undefined` when it did not
   * declare it (the declaration carries no settings today, so the object is `{}`).
   */
  private getTasksExtension(): Record<string, unknown> | undefined {
    return declaredExtensionSettings(this.client.getServerCapabilities(), TASKS_EXTENSION_KEY);
  }

  /**
   * Whether `tools/call` can run as a task on this connection: on 2025-11-25 the server
   * must advertise `tasks.requests.tools.call`; on 2026-07-28 it must declare the Tasks
   * extension (and then decides per call whether to actually create one).
   */
  supportsTasksForToolCall(): boolean {
    if (this.getProtocolEra() === 'modern') return this.getTasksExtension() !== undefined;
    const capabilities = this.client.getServerCapabilities();
    return !!capabilities?.tasks?.requests?.tools?.call;
  }

  /**
   * Refuse task traffic a 2026-07-28 server has not promised to serve. The extension is
   * opt-in on both sides, and a server that does not declare it answers `tasks/*` with an
   * error (or not at all) — so say so up front instead of discovering it on the wire.
   * Legacy connections pass: the 2025 core protocol has the methods regardless, and the
   * server's own capability decides what it serves.
   *
   * Public so the bridge can reject `tools-call --task/--detach` before dispatching:
   * without that check a detached call would silently run the tool synchronously and hand
   * the caller a tool result where it expects a task. Always call this *outside* the try
   * blocks below, so its message reaches the user as-is instead of nested in a
   * "Failed to ..." wrapper.
   */
  assertTasksAvailable(): void {
    if (this.getProtocolEra() === 'modern' && this.getTasksExtension() === undefined) {
      throw new ServerError(tasksNotDeclaredMessage());
    }
  }

  /**
   * The task a 2026-07-28 server created in lieu of the tool result, lifted out of the
   * placeholder the response shim produced — or `undefined` when `result` is the real
   * tool result. Validated here, since the shim only carries the object across. It is the
   * bare `Task` of a `CreateTaskResult`: whatever state it is in, its outcome is not
   * inlined here but fetched with `tasks/get` (see {@link followCreatedTask}).
   */
  private takeCreatedTask(result: CallToolResult): ExtensionTask | undefined {
    const created = this.tasksShim.takeCreatedTask(result);
    if (!created) return undefined;
    const task = validateCreatedTask(created);
    if (task instanceof Error) {
      throw new ServerError(`Server answered tools/call with a task, but ${task.message}`);
    }
    return task;
  }

  /**
   * Issue a task-augmented `tools/call` (2025-11-25 `task: {}` parameter) and return the
   * created task. The tool keeps running on the server after this returns.
   */
  private async createLegacyToolTask(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<Task> {
    const params: Record<string, unknown> = {
      name,
      arguments: args || {},
      task: {},
    };
    if (meta) {
      params._meta = meta;
    }
    const result = await this.client.request(
      { method: 'tools/call', params },
      CreateTaskResultSchema,
      this.getRequestOptions()
    );
    this.logger.debug(`Task created: ${result.task.taskId}`);
    return result.task;
  }

  /**
   * Call a tool with task-augmented execution and wait for the tool result, reporting the
   * task's progress through `onUpdate`.
   *
   * On 2025-11-25 connections this asks the server for a task, polls it and fetches the
   * result. On 2026-07-28 connections the server decides: when it answers with a task the
   * task is polled to its end, and when it answers with the result right away that result
   * is returned — the flag only expresses willingness to wait, which is the most a client
   * can express under the extension.
   */
  async callToolWithTask(
    name: string,
    args?: Record<string, unknown>,
    onUpdate?: (update: TaskUpdate) => void,
    meta?: Record<string, unknown>
  ): Promise<CallToolResult> {
    this.assertTasksAvailable();
    if (this.getProtocolEra() === 'modern') {
      return this.callTool(name, args, meta, onUpdate);
    }
    try {
      this.logger.debug(`Calling tool with task: ${name}`, {
        argumentKeys: Object.keys(args ?? {}),
      });
      const created = await this.createLegacyToolTask(name, args, meta);
      onUpdate?.(taskToUpdate(created));
      return await this.pollTask(created.taskId, onUpdate);
    } catch (error) {
      if (error instanceof ServerError) throw error;
      this.logger.error(`Failed to call tool ${name} with task:`, error);
      throw new ServerError(`Failed to call tool ${name} with task: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Call a tool with task-augmented execution in detached mode: return as soon as the
   * server has handed out a task, without waiting for the tool to finish.
   *
   * On 2026-07-28 connections the server may decline to create a task and answer with the
   * tool result instead; that result is then returned in the outcome's `result` field —
   * the tool has run, and nothing is left to detach from.
   */
  async callToolDetached(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<DetachedToolCall> {
    this.assertTasksAvailable();
    try {
      this.logger.debug(`Calling tool detached: ${name}`, {
        argumentKeys: Object.keys(args ?? {}),
      });
      if (this.getProtocolEra() !== 'modern') {
        return { task: await this.createLegacyToolTask(name, args, meta) };
      }
      const result = await this.sendToolCall(name, args, meta);
      const created = this.takeCreatedTask(result);
      if (created) {
        this.logger.debug(`Task created: ${created.taskId}`);
        return { task: created };
      }
      this.logger.debug(`Tool ${name} completed synchronously; the server created no task`);
      return { result };
    } catch (error) {
      if (error instanceof ServerError) throw error;
      this.logger.error(`Failed to call tool ${name} detached:`, error);
      throw new ServerError(`Failed to call tool ${name} detached: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Poll a task by ID until it reaches a terminal state and return the tool result.
   * Used for crash recovery — reconnect to an existing task — and by `tasks-result`.
   */
  async pollTask(taskId: string, onUpdate?: (update: TaskUpdate) => void): Promise<CallToolResult> {
    this.assertTasksAvailable();
    try {
      this.logger.debug(`Polling task: ${taskId}`);
      if (this.getProtocolEra() === 'modern') {
        const task = await this.getExtensionTask(taskId);
        onUpdate?.(taskToUpdate(task));
        return await this.awaitExtensionTask(task, onUpdate);
      }

      while (true) {
        const task = await this.getLegacyTask(taskId);
        onUpdate?.(taskToUpdate(task));

        if (isTerminalTaskStatus(task.status)) {
          if (task.status === 'completed') {
            // Fetch the actual tool result — the task status only carries a
            // human-readable message, not the tool output.
            return await this.getLegacyTaskResult(taskId);
          }
          throw new ServerError(
            `Task ${taskId} ${task.status}: ${task.statusMessage || 'no details'}`
          );
        }

        // input_required: tasks/result delivers the queued server messages and
        // blocks until the task reaches a terminal state.
        if (task.status === 'input_required') {
          return await this.getLegacyTaskResult(taskId);
        }

        await sleep(DEFAULT_TASK_POLL_INTERVAL_MILLIS);
      }
    } catch (error) {
      if (error instanceof ServerError) throw error;
      this.logger.error(`Failed to poll task ${taskId}:`, error);
      throw new ServerError(`Failed to poll task ${taskId}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Follow the task a server created in lieu of a tool result to its end. The seed of a
   * `CreateTaskResult` never inlines the outcome — only `tasks/get` does — so a task
   * handed out already in a terminal state is fetched once before it is unwrapped; one
   * still running is polled like any other.
   */
  private async followCreatedTask(
    seed: ExtensionTask,
    onUpdate?: (update: TaskUpdate) => void
  ): Promise<CallToolResult> {
    if (!isTerminalTaskStatus(seed.status)) return this.awaitExtensionTask(seed, onUpdate);
    this.logger.debug(`Task ${seed.taskId} was handed out already ${seed.status}, fetching it`);
    return this.extensionTaskOutcome(await this.getExtensionTask(seed.taskId));
  }

  /**
   * Follow a 2026-07-28 task to its end: poll `tasks/get` at the cadence the server asks
   * for until the status is terminal, then return the tool result it carries or throw
   * the outcome that ended it. `initial` is a detailed task (from `tasks/get`) or a seed
   * that is still running; a terminal seed goes through {@link followCreatedTask}.
   */
  private async awaitExtensionTask(
    initial: ExtensionTask,
    onUpdate?: (update: TaskUpdate) => void
  ): Promise<CallToolResult> {
    let task = initial;
    const input =
      this.elicitationHandler &&
      new InputFlow(this.elicitationHandler, {
        // A task has no deadline, and so neither has what it waits for
        timeoutMillis: Infinity,
        taskId: task.taskId,
      });
    const answeredKeys = new Set<string>();
    while (!isTerminalTaskStatus(task.status)) {
      if (task.status === 'input_required') {
        await this.answerTaskInput(task, input, answeredKeys);
      }
      await sleep(taskPollDelayMillis(task));
      task = await this.getExtensionTask(task.taskId);
      onUpdate?.(taskToUpdate(task));
    }
    return this.extensionTaskOutcome(task);
  }

  /**
   * Answer what a 2026-07-28 task asks for, or throw that it is waiting for input when that
   * is not possible. All or nothing: a task that also wants something mcpc cannot provide
   * would not get any further, so the user is not asked for the rest either.
   *
   * `answeredKeys` holds the requests already answered: `tasks/update` is acknowledged before
   * it takes effect, so the next `tasks/get` may still list them.
   */
  private async answerTaskInput(
    task: ExtensionTask,
    input: InputFlow | undefined,
    answeredKeys: Set<string>
  ): Promise<void> {
    const waiting = (): ServerError =>
      new ServerError(
        taskInputRequiredMessage(task.taskId, inputRequestMethods(task), input !== undefined)
      );
    if (!input || inputRequestMethods(task).some((method) => method !== 'elicitation/create')) {
      throw waiting();
    }

    const requests = Object.entries(task.inputRequests ?? {}).filter(
      ([key]) => !answeredKeys.has(key)
    );
    if (requests.length === 0) return;

    const { signal } = new AbortController();
    const answers = await Promise.all(
      requests.map(async ([key, request]) => {
        return [key, await input.answer(elicitationParams(request), signal)] as const;
      })
    );
    if (answers.some(([, answer]) => answer === 'unattended')) throw waiting();

    await this.client.request(
      {
        method: 'tasks/update',
        params: { taskId: task.taskId, inputResponses: Object.fromEntries(answers) },
      },
      TaskAcknowledgementSchema,
      this.getRequestOptions()
    );
    for (const [key] of answers) answeredKeys.add(key);
    this.logger.debug(`Answered ${answers.length} input request(s) of task ${task.taskId}`);
  }

  /** The tool result a finished 2026-07-28 task holds, or the outcome that ended it. */
  private async extensionTaskOutcome(task: ExtensionTask): Promise<CallToolResult> {
    const detail = task.statusMessage ? `: ${task.statusMessage}` : '';
    switch (task.status) {
      case 'completed': {
        // The spec types it as "the original request's result"; make sure it is one
        // before handing it to renderers that trust the CallToolResult shape.
        const outcome = await CallToolResultSchema['~standard'].validate(task.result);
        if (outcome.issues) {
          const problems = outcome.issues.map((issue) => issue.message).join('; ');
          throw new ServerError(
            `Task ${task.taskId} completed, but its result is not a valid tool result: ${problems}`
          );
        }
        return outcome.value as CallToolResult;
      }
      case 'failed': {
        const error = task.error;
        const reason = error ? `${error.message} (code ${error.code})` : 'no details';
        throw new ServerError(`Task ${task.taskId} failed: ${reason}${detail}`);
      }
      case 'cancelled':
        throw new ServerError(`Task ${task.taskId} was cancelled${detail}`);
      default:
        throw new ServerError(`Task ${task.taskId} is ${task.status}${detail}`);
    }
  }

  /**
   * `tasks/get` of the 2026-07-28 extension. The explicit result schema is what lets the
   * request through the SDK's era gate: the typed overload still knows the name only as a
   * 2025-11-25 method.
   */
  private async getExtensionTask(taskId: string): Promise<ExtensionTask> {
    const task = await this.client.request(
      { method: 'tasks/get', params: { taskId } },
      ExtensionTaskSchema,
      this.getRequestOptions()
    );
    this.logger.debug(`Task ${taskId} status: ${task.status}`);
    return task;
  }

  /** `tasks/get` of the 2025-11-25 core protocol. */
  private async getLegacyTask(taskId: string): Promise<Task> {
    const task = await this.client.request(
      { method: 'tasks/get', params: { taskId } },
      GetTaskResultSchema,
      this.getRequestOptions()
    );
    this.logger.debug(`Task ${taskId} status: ${task.status}`);
    return task;
  }

  /** `tasks/result` of the 2025-11-25 core protocol: blocks server-side until the task ends. */
  private async getLegacyTaskResult(taskId: string): Promise<CallToolResult> {
    const result = await this.client.request(
      { method: 'tasks/result', params: { taskId } },
      CallToolResultSchema,
      this.getRequestOptions()
    );
    this.logger.debug(`Task ${taskId} result received`);
    return result;
  }

  /**
   * List tasks on the server (2025-11-25 `tasks/list`).
   *
   * The 2026-07-28 extension has no listing, so this refuses on modern connections; the
   * bridge answers `tasks-list` there from its record of the tasks the session created.
   */
  async listTasks(cursor?: string): Promise<TasksPage> {
    this.assertTasksAvailable();
    if (this.getProtocolEra() === 'modern') {
      throw new ServerError(tasksListUnavailableMessage(this.negotiatedProtocolVersion));
    }
    try {
      this.logger.debug('Listing tasks...', cursor ? { cursor } : {});
      const result = await this.client.request(
        { method: 'tasks/list', ...(cursor ? { params: { cursor } } : {}) },
        ListTasksResultSchema,
        this.getRequestOptions()
      );
      this.logger.debug(`Found ${result.tasks.length} tasks`);
      return result;
    } catch (error) {
      this.logger.error('Failed to list tasks:', error);
      throw new ServerError(`Failed to list tasks: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Get a task's current state. On 2026-07-28 connections the answer inlines the tool
   * result once the task has completed (and the error once it has failed).
   */
  async getTask(taskId: string): Promise<AnyTask> {
    this.assertTasksAvailable();
    try {
      this.logger.debug(`Getting task: ${taskId}`);
      return this.getProtocolEra() === 'modern'
        ? await this.getExtensionTask(taskId)
        : await this.getLegacyTask(taskId);
    } catch (error) {
      this.logger.error(`Failed to get task ${taskId}:`, error);
      throw new ServerError(`Failed to get task ${taskId}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Get the final result of a task, waiting until the task reaches a terminal state:
   * server-side via `tasks/result` on 2025-11-25 connections, by polling `tasks/get` on
   * 2026-07-28 ones (the extension inlines the result in the task).
   */
  async getTaskResult(taskId: string): Promise<CallToolResult> {
    this.assertTasksAvailable();
    try {
      this.logger.debug(`Getting task result: ${taskId}`);
      if (this.getProtocolEra() === 'modern') {
        return await this.awaitExtensionTask(await this.getExtensionTask(taskId));
      }
      return await this.getLegacyTaskResult(taskId);
    } catch (error) {
      if (error instanceof ServerError) throw error;
      this.logger.error(`Failed to get task result ${taskId}:`, error);
      throw new ServerError(`Failed to get task result ${taskId}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Cancel a task and return its state afterwards.
   *
   * On 2025-11-25 connections the server answers with the task itself. On 2026-07-28
   * ones `tasks/cancel` is an acknowledgement of intent — cancellation is cooperative and
   * eventually consistent, so the task may still be `working` or end `completed` — and
   * the state comes from a `tasks/get` right after, so callers see what the server made
   * of the request.
   */
  async cancelTask(taskId: string): Promise<AnyTask> {
    this.assertTasksAvailable();
    try {
      this.logger.debug(`Cancelling task: ${taskId}`);
      if (this.getProtocolEra() === 'modern') {
        await this.client.request(
          { method: 'tasks/cancel', params: { taskId } },
          TaskAcknowledgementSchema,
          this.getRequestOptions()
        );
        this.logger.debug(`Cancellation of task ${taskId} acknowledged`);
        return await this.getExtensionTask(taskId);
      }
      const result = await this.client.request(
        { method: 'tasks/cancel', params: { taskId } },
        CancelTaskResultSchema,
        this.getRequestOptions()
      );
      this.logger.debug(`Task ${taskId} cancelled`);
      return result;
    } catch (error) {
      this.logger.error(`Failed to cancel task ${taskId}:`, error);
      throw new ServerError(`Failed to cancel task ${taskId}: ${(error as Error).message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Get the underlying SDK client instance
   * Use this for advanced operations not covered by the wrapper
   */
  getSDKClient(): SDKClient {
    return this.client;
  }
}
