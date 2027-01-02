/**
 * Answering the input requests of one 2026-07-28 request.
 *
 * Before 2026-07-28 a server asks with an `elicitation/create` request, waits for the answer
 * and goes on. Now it ends the request with `input_required` instead, and the client repeats
 * the request with the answers in it (the SDK does the repeating; for a task, `McpClient`
 * sends the answers with `tasks/update`). The server keeps nothing in between, so two things
 * that used to be the server's business fall to the client, for as long as the request goes on:
 *
 * - Waiting for a browser step. `accept` only means the user agreed to open the URL. When the
 *   step is not finished yet, the repeated request comes back at once with the same URL. That
 *   is a "not yet": wait a little and repeat, without asking the user again.
 * - Giving up. Nothing else ends a request whose server asks again after every answer.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ElicitAnswer } from '../lib/types.js';

/** An elicitation as the server sent it. Nothing about it has been checked. */
export interface ElicitationRequest {
  params: Record<string, unknown>;
  /** Aborts when the server withdraws the request, or the request it belongs to fails. */
  signal: AbortSignal;
  /**
   * Set on 2026-07-28, where the elicitation is known to belong to the request in whose
   * async context the handler runs.
   */
  flow?: {
    /** How long a browser step may take. Nothing times a form. */
    timeoutMillis: number;
    /** The task that asks, when it is one. */
    taskId?: string | undefined;
  };
}

/** Answers an elicitation, or returns `unattended` when there is nobody who could. */
export type ElicitationHandler = (
  request: ElicitationRequest
) => Promise<ElicitAnswer | 'unattended'>;

/** How often to check whether a browser step is finished. */
const URL_RECHECK_MILLIS = 3_000;

/** How many elicitations one request may put in front of the user. */
export const MAX_ELICITATIONS_PER_REQUEST = 25;

/** How often in a row a request may come back without asking for anything (the SDK's limit). */
const MAX_IDLE_ROUNDS = 10;

export class InputFlow {
  private asked = 0;
  private idleRounds = 0;
  /** The URLs the user agreed to open, and when. */
  private readonly acceptedUrls = new Map<unknown, number>();

  constructor(
    private readonly handler: ElicitationHandler,
    private readonly options: {
      timeoutMillis: number;
      taskId?: string;
      urlRecheckMillis?: number;
    }
  ) {}

  async answer(
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ElicitAnswer | 'unattended'> {
    this.idleRounds = 0;
    const isUrl = params.mode === 'url';
    const acceptedAt = isUrl ? this.acceptedUrls.get(params.url) : undefined;
    if (acceptedAt !== undefined) {
      const { timeoutMillis } = this.options;
      if (Date.now() - acceptedAt >= timeoutMillis) {
        throw new Error(
          `the browser step was not finished within ${Math.round(timeoutMillis / 1000)} seconds ` +
            `(use --timeout to wait longer)`
        );
      }
      await abortableSleep(this.options.urlRecheckMillis ?? URL_RECHECK_MILLIS, signal);
      return { action: 'accept' };
    }

    this.asked += 1;
    if (this.asked > MAX_ELICITATIONS_PER_REQUEST) {
      throw new Error(
        `the server asked for input more than ${MAX_ELICITATIONS_PER_REQUEST} times, giving up`
      );
    }
    const { timeoutMillis, taskId } = this.options;
    const answer = await this.handler({ params, signal, flow: { timeoutMillis, taskId } });
    if (isUrl && answer !== 'unattended' && answer.action === 'accept') {
      this.acceptedUrls.set(params.url, Date.now());
    }
    return answer;
  }

  /** Call before every repetition of the request. */
  noteRound(): void {
    this.idleRounds += 1;
    if (this.idleRounds > MAX_IDLE_ROUNDS) {
      throw new Error(`the server kept the request open without asking for anything, giving up`);
    }
  }
}

function abortableSleep(millis: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, millis);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

const currentFlow = new AsyncLocalStorage<InputFlow>();

/** Run `fn` so that the elicitations it causes are answered through `flow`. */
export function runInFlow<T>(flow: InputFlow, fn: () => T): T {
  return currentFlow.run(flow, fn);
}

export function getCurrentFlow(): InputFlow | undefined {
  return currentFlow.getStore();
}
