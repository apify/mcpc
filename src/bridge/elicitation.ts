/**
 * Routes the server's elicitations to the CLI whose command caused them, over the IPC socket
 * the command came in on, and returns the CLI's answer.
 *
 * Whom to ask is decided in this order:
 * 1. The elicitation names a task (`io.modelcontextprotocol/related-task`): the CLI that
 *    follows it.
 * 2. It arrived in the async context of a request: the CLI that made it. This is always so on
 *    2026-07-28, and on older connections when the server asks on the response stream of the
 *    request (Streamable HTTP).
 * 3. Otherwise (stdio, or the standalone stream) the only request in progress, unless calls of
 *    proxy clients are in progress too: then it could be one of theirs.
 *
 * With nobody to ask, the elicitation is declined and logged. That includes everything that
 * clients of `connect --proxy` cause: passing elicitations on to them is not supported.
 *
 * Every elicitation that was passed to a CLI ends, by the first of: the CLI's answer, the
 * server withdrawing it, the URL step completing, the CLI disconnecting, its request ending,
 * or the bridge shutting down. Submitted values are never logged.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'crypto';
import type { Socket } from 'net';
import { MAX_ELICITATIONS_PER_REQUEST, type ElicitationRequest } from '../core/input-flow.js';
import type { Logger } from '../lib/logger.js';
import type {
  ElicitAnswer,
  ElicitCancelReason,
  ElicitRequestOptions,
  ElicitRequestPayload,
  ElicitRequestedSchema,
  ElicitResponsePayload,
  IpcMessage,
} from '../lib/types.js';
import {
  MAX_ELICIT_MESSAGE_CHARS,
  getSchemaIssues,
  sanitizeForTerminal,
  toSafeHttpUrl,
  validateElicitationContent,
} from '../lib/elicitation.js';

const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';

/** How many elicitations one request may have open at the same time. */
const MAX_PENDING_PER_REQUEST = 4;

/** Length limit for server text in bridge log lines. */
const LOG_TEXT_MAX_CHARS = 300;

type Outcome = ElicitAnswer | 'unattended';
const DECLINE: ElicitAnswer = { action: 'decline' };

export interface ElicitationBrokerOptions {
  sendToSocket: (socket: Socket, message: IpcMessage) => void;
  logger: Logger;
  /** Timeout of requests made without `--timeout`, for the deadline shown in prompts. */
  getDefaultTimeoutMillis: () => number;
}

interface BeginRequestOptions {
  id: string;
  socket: Socket;
  /** What the CLI declared on the IPC request (absent for a CLI without elicitation). */
  elicit?: ElicitRequestOptions | undefined;
  /** The `--timeout` of the request, if any. */
  timeoutMillis?: number | undefined;
  /** The request polls a task, so no timeout ends it while a prompt is open. */
  isTask?: boolean | undefined;
}

/** A request of a CLI in progress. Call `end()` when it settles. */
export interface ElicitationScope {
  /** Run the request, so that elicitations can be traced back to it. */
  run<T>(fn: () => T): T;
  /** The request follows this task: route its elicitations here. */
  addTaskId(taskId: string): void;
  end(): void;
}

interface RequestEntry {
  readonly id: string;
  readonly socket: Socket;
  /** Cleared when the CLI disconnects. */
  elicit: ElicitRequestOptions | undefined;
  /** When the request times out, unless nothing is timing it. */
  readonly deadlineMillis: number | undefined;
  readonly taskIds: Set<string>;
  /** Elicitations passed to the CLI so far. */
  askedCount: number;
  ended: boolean;
}

interface PendingElicitation {
  readonly elicitId: string;
  readonly entry: RequestEntry;
  /** Form mode: what the answer is checked against. */
  readonly requestedSchema?: ElicitRequestedSchema;
  /** URL mode: the server's id for `notifications/elicitation/complete`. */
  readonly elicitationId?: string;
  /** Takes effect once; later calls do nothing. */
  settle: (outcome: Outcome) => void;
}

/** What is asked, after checking the server's request. */
type Question =
  | { mode: 'form'; message: string; requestedSchema: ElicitRequestedSchema }
  | { mode: 'url'; message: string; url: string; elicitationId?: string };

const forLog = (text: string): string =>
  sanitizeForTerminal(text, { maxChars: LOG_TEXT_MAX_CHARS, singleLine: true });

export class ElicitationBroker {
  private readonly logger: Logger;
  private readonly requests = new Map<string, RequestEntry>();
  private readonly byTask = new Map<string, RequestEntry>();
  private readonly pending = new Map<string, PendingElicitation>();
  /** URL steps the user agreed to, by the server's id, until the server reports them done. */
  private readonly acceptedUrls = new Map<string, { entry: RequestEntry; elicitId: string }>();
  /** Calls of proxy clients in progress. */
  private externalCount = 0;
  private readonly origin = new AsyncLocalStorage<RequestEntry | 'external'>();

  constructor(private readonly options: ElicitationBrokerOptions) {
    this.logger = options.logger;
  }

  beginRequest(options: BeginRequestOptions): ElicitationScope {
    const entry: RequestEntry = {
      id: options.id,
      socket: options.socket,
      elicit: options.elicit,
      deadlineMillis: options.isTask
        ? undefined
        : Date.now() + (options.timeoutMillis ?? this.options.getDefaultTimeoutMillis()),
      taskIds: new Set(),
      askedCount: 0,
      ended: false,
    };
    this.requests.set(entry.id, entry);

    return {
      run: (fn) => this.origin.run(entry, fn),
      addTaskId: (taskId) => {
        if (entry.ended) return;
        entry.taskIds.add(taskId);
        this.byTask.set(taskId, entry);
      },
      end: () => this.endRequest(entry),
    };
  }

  private endRequest(entry: RequestEntry): void {
    if (entry.ended) return;
    entry.ended = true;
    this.requests.delete(entry.id);
    for (const taskId of entry.taskIds) {
      if (this.byTask.get(taskId) === entry) this.byTask.delete(taskId);
    }
    for (const pending of this.pendingOf(entry)) {
      this.sendCancel(entry, pending.elicitId, 'request-ended');
      pending.settle(DECLINE);
    }
    this.forgetAcceptedUrls((accepted) => accepted.entry === entry);
  }

  /** Run a call made for a proxy client, whose elicitations no CLI must be asked. */
  async runExternal<T>(fn: () => Promise<T>): Promise<T> {
    this.externalCount += 1;
    try {
      return await this.origin.run('external', fn);
    } finally {
      this.externalCount -= 1;
    }
  }

  /** Answer an elicitation of the server. Never rejects. */
  async handle(request: ElicitationRequest): Promise<Outcome> {
    const question = this.parse(request.params);
    if (!question) return DECLINE;

    const relatedTaskId = relatedTaskIdOf(request.params);
    const entry = this.correlate(relatedTaskId, request.flow !== undefined);
    if (!entry?.elicit?.supported) {
      this.logUnattended(question, entry, request.flow?.taskId);
      return 'unattended';
    }
    if (this.pendingOf(entry).length >= MAX_PENDING_PER_REQUEST) {
      this.logger.warn(
        `Declined an elicitation: request ${entry.id} already has ${MAX_PENDING_PER_REQUEST} open`
      );
      return DECLINE;
    }
    // Nothing else stops a server that asks again and again on one request up to 2025-11-25
    if (entry.askedCount >= MAX_ELICITATIONS_PER_REQUEST) {
      this.logger.debug(`Declined an elicitation: request ${entry.id} has had too many`);
      return DECLINE;
    }
    entry.askedCount += 1;
    return await this.ask(entry, question, request, request.flow?.taskId ?? relatedTaskId);
  }

  /** Check what the server sent. Logs the reason and returns undefined when it cannot be asked. */
  private parse(params: Record<string, unknown>): Question | undefined {
    const message = typeof params.message === 'string' ? params.message : '';
    const decline = (reason: string): undefined => {
      this.logger.warn(`Declined an elicitation: ${forLog(reason)}. Message: "${forLog(message)}"`);
      return undefined;
    };

    // Needs the tasks.requests.elicitation capability, which mcpc does not declare
    if (params.task) return decline('it asks to be run as a task');

    if (params.mode === 'url') {
      const url = toSafeHttpUrl(params.url);
      if (!url) return decline('its URL is missing, too long or not http(s)');
      const { elicitationId } = params;
      return {
        mode: 'url',
        message,
        url,
        ...(typeof elicitationId === 'string' && { elicitationId }),
      };
    }
    if (params.mode !== undefined && params.mode !== 'form') return decline('unknown mode');
    const issues = getSchemaIssues(params.requestedSchema);
    if (issues.length > 0) return decline(issues.join('; '));
    const schema = params.requestedSchema as ElicitRequestedSchema;
    return {
      mode: 'form',
      message,
      requestedSchema: { ...schema, properties: schema.properties ?? {} },
    };
  }

  private correlate(taskId: string | undefined, isOriginKnown: boolean): RequestEntry | undefined {
    if (taskId !== undefined) return this.byTask.get(taskId);

    const origin = this.origin.getStore();
    if (origin === 'external') return undefined;
    // One that comes after its request has ended must not fall to another command
    if (origin) return origin.ended ? undefined : origin;
    // A 2026-07-28 request that no CLI made is the bridge's own (a resource being synced)
    if (isOriginKnown) return undefined;

    const [only] = this.requests.values();
    return this.requests.size === 1 && this.externalCount === 0 ? only : undefined;
  }

  /** Pass the question to the CLI and wait for the outcome. */
  private ask(
    entry: RequestEntry,
    question: Question,
    { signal, flow }: ElicitationRequest,
    taskId: string | undefined
  ): Promise<Outcome> {
    const elicitId = randomUUID();
    const deadlineMillis = !flow
      ? entry.deadlineMillis
      : // No timer runs while the user fills in a form; a browser step has its own
        question.mode === 'url' && Number.isFinite(flow.timeoutMillis)
        ? Date.now() + flow.timeoutMillis
        : undefined;
    const payload: ElicitRequestPayload = {
      elicitId,
      mode: question.mode,
      message: question.message.slice(0, MAX_ELICIT_MESSAGE_CHARS),
      ...(question.mode === 'form'
        ? { requestedSchema: question.requestedSchema }
        : { url: question.url }),
      ...(deadlineMillis !== undefined && { deadlineAt: new Date(deadlineMillis).toISOString() }),
      ...(taskId !== undefined && { taskId }),
    };

    return new Promise<Outcome>((resolve) => {
      const onAbort = (): void => {
        this.sendCancel(entry, elicitId, 'server-cancel');
        pending.settle({ action: 'cancel' });
      };
      const elicitationId = question.mode === 'url' ? question.elicitationId : undefined;
      const pending: PendingElicitation = {
        elicitId,
        entry,
        ...(question.mode === 'form' && { requestedSchema: question.requestedSchema }),
        ...(elicitationId !== undefined && { elicitationId }),
        settle: (outcome) => {
          if (!this.pending.delete(elicitId)) return;
          signal.removeEventListener('abort', onAbort);
          const action = outcome === 'unattended' ? 'left unanswered' : outcome.action;
          this.logger.info(`${question.mode} elicitation of request ${entry.id}: ${action}`);
          if (action === 'accept' && elicitationId !== undefined && !entry.ended) {
            this.acceptedUrls.set(elicitationId, { entry, elicitId });
          }
          resolve(outcome);
        },
      };
      this.pending.set(elicitId, pending);

      if (signal.aborted) {
        pending.settle({ action: 'cancel' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const forTask = taskId === undefined ? '' : ` (task ${forLog(taskId)})`;
      this.logger.info(
        `Passing a ${question.mode} elicitation to the CLI of request ${entry.id}${forTask}`
      );
      try {
        this.options.sendToSocket(entry.socket, {
          type: 'elicit-request',
          id: entry.id,
          elicitRequest: payload,
        });
      } catch (error) {
        this.logger.warn(`Failed to pass an elicitation to the CLI: ${(error as Error).message}`);
        pending.settle('unattended');
      }
    });
  }

  /** An `elicit-response` from the CLI on `socket`. */
  handleResponse(socket: Socket, { elicitId, action, content }: ElicitResponsePayload): void {
    const pending = this.pending.get(elicitId);
    if (!pending || pending.entry.socket !== socket) {
      this.logger.debug(`Ignoring the answer to an elicitation that is not open: ${elicitId}`);
      return;
    }
    if (action !== 'accept') {
      pending.settle({ action: action === 'cancel' ? 'cancel' : 'decline' });
      return;
    }
    // Accepting a URL carries no content: what the user enters stays with the web page
    if (!pending.requestedSchema) {
      pending.settle({ action: 'accept' });
      return;
    }
    // The SDK does not check the answer, and a server may not either
    const checked = validateElicitationContent(pending.requestedSchema, content ?? {});
    if (!checked.ok) {
      this.logger.error(
        `The answer to an elicitation does not match what was asked, declining instead: ` +
          forLog(checked.issues.join('; '))
      );
      pending.settle(DECLINE);
      return;
    }
    pending.settle({ action: 'accept', content: checked.content });
  }

  /**
   * `notifications/elicitation/complete`: the user finished a URL step. If the CLI is still
   * asking for consent (the URL can be opened anywhere), that is consent enough.
   */
  handleComplete(elicitationId: string): void {
    for (const pending of this.pending.values()) {
      if (pending.elicitationId === elicitationId) {
        this.sendCancel(pending.entry, pending.elicitId, 'complete');
        pending.settle({ action: 'accept' });
        this.acceptedUrls.delete(elicitationId);
        return;
      }
    }
    const accepted = this.acceptedUrls.get(elicitationId);
    if (accepted) {
      this.acceptedUrls.delete(elicitationId);
      this.sendCancel(accepted.entry, accepted.elicitId, 'complete');
      return;
    }
    this.logger.debug(
      `Ignoring the completion of an unknown elicitation: ${forLog(elicitationId)}`
    );
  }

  /** The CLI on `socket` is gone, so nobody will answer what it was asked. */
  handleSocketClosed(socket: Socket): void {
    for (const entry of this.requests.values()) {
      if (entry.socket === socket) entry.elicit = undefined;
    }
    for (const pending of [...this.pending.values()]) {
      if (pending.entry.socket === socket) pending.settle('unattended');
    }
    this.forgetAcceptedUrls((accepted) => accepted.entry.socket === socket);
  }

  shutdown(): void {
    for (const pending of [...this.pending.values()]) pending.settle({ action: 'cancel' });
    this.acceptedUrls.clear();
  }

  private pendingOf(entry: RequestEntry): PendingElicitation[] {
    return [...this.pending.values()].filter((pending) => pending.entry === entry);
  }

  private forgetAcceptedUrls(matches: (accepted: { entry: RequestEntry }) => boolean): void {
    for (const [elicitationId, accepted] of this.acceptedUrls) {
      if (matches(accepted)) this.acceptedUrls.delete(elicitationId);
    }
  }

  private sendCancel(entry: RequestEntry, elicitId: string, reason: ElicitCancelReason): void {
    try {
      this.options.sendToSocket(entry.socket, {
        type: 'elicit-cancel',
        id: entry.id,
        elicitCancel: { elicitId, reason },
      });
    } catch (error) {
      this.logger.debug(`Failed to call off an elicitation: ${(error as Error).message}`);
    }
  }

  /** Log an elicitation nobody was asked, with what is needed to follow up on it by hand. */
  private logUnattended(
    question: Question,
    entry: RequestEntry | undefined,
    taskId: string | undefined
  ): void {
    const what =
      taskId === undefined
        ? `Declined a ${question.mode} elicitation`
        : `Left a ${question.mode} elicitation of task ${forLog(taskId)} unanswered`;
    const why = entry ? 'its command is no longer attached' : 'no command to ask';
    const details =
      question.mode === 'url'
        ? `URL: ${question.url}`
        : `Fields: ${forLog(Object.keys(question.requestedSchema.properties).join(', ')) || '(none)'}`;
    this.logger.info(`${what} (${why}). Message: "${forLog(question.message)}". ${details}`);
  }
}

function relatedTaskIdOf(params: Record<string, unknown>): string | undefined {
  const meta = params._meta as Record<string, unknown> | null | undefined;
  const related = meta?.[RELATED_TASK_META_KEY] as { taskId?: unknown } | null | undefined;
  return typeof related?.taskId === 'string' ? related.taskId : undefined;
}
