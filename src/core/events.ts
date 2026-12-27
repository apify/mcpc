/**
 * MCP Events (`io.modelcontextprotocol/events`, SEP-3415) on top of the SDK's client.
 *
 * The protocol work is the SDK's: its `subscribe()` picks a delivery mode the event type
 * offers, reconnects, removes duplicates and tracks the cursor. This module turns one
 * subscription into the two operations mcpc has, so that neither the user nor the rest of
 * mcpc needs to know whether a server serves `events/poll`, `events/stream` or both:
 *
 * - `poll()` returns what is new since a cursor and ends the subscription;
 * - `stream()` reports events until it is told to stop.
 *
 * Two things `subscribe()` does not tell are picked up on the side, for the subscription
 * they belong to (`AsyncLocalStorage`, as the bridge runs several at once): whether a poll
 * has more pages to come, and that its first request failed, which the SDK only reports to
 * the client's `onerror` and keeps retrying.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  EventsError,
  NoCompatibleDeliveryModeError,
  type SubscribeOptions,
} from '@modelcontextprotocol/client/ext/events';
import { McpError, NetworkError, ServerError } from '../lib/errors.js';
import type {
  EventDescriptor,
  EventOccurrence,
  EventsRequest,
  EventStreamUpdate,
  PollEventsOutcome,
} from '../lib/types.js';

/** A poll answer is queued in one go, so this only lets the event loop turn. */
const POLL_SETTLE_MILLIS = 10;
/**
 * A push stream never says that it has replayed everything after the cursor, so `poll()`
 * takes silence for it: a longer one before the first event, which the server may have to
 * look up, and a shorter one between events. An event that comes later is not lost, the
 * returned cursor is before it.
 */
const PUSH_FIRST_EVENT_MILLIS = 2_000;
const PUSH_NEXT_EVENT_MILLIS = 300;

/** What the SDK did for one subscription, beyond the events it delivered. */
interface SubscriptionActivity {
  /** `events/poll` requests that have not been answered yet. */
  pendingPolls: number;
  /** The last poll answer said that there are more events to fetch. */
  hasMore: boolean;
  /** Some events after the cursor were no longer on the server. */
  hasGap?: true;
  /** The error of the last request, when the SDK is going to retry it. */
  retriedError?: unknown;
}

const TIMED_OUT = Symbol('timed out');

/** The SDK reports an error it retries as `Error("… failed and is retried: …", { cause })`. */
function retriedErrorOf(error: Error): unknown {
  return / failed and is retried: /.test(error.message) ? (error.cause ?? error) : undefined;
}

export class EventsClient {
  private readonly activity = new AsyncLocalStorage<SubscriptionActivity>();

  /** Pass to the SDK client's `extensions` option. */
  readonly extension: EventsClientExtension;

  constructor(getRequestTimeoutMillis: () => number) {
    const { activity } = this;
    this.extension = new (class extends EventsClientExtension {
      override setup(ctx: Parameters<EventsClientExtension['setup']>[0]): void {
        // Every request of the extension goes through the client it is set up on
        const { client } = ctx;
        const request = client.request.bind(client) as (
          message: { method: string },
          schema: unknown,
          options?: object
        ) => Promise<unknown>;
        client.request = (async (message: { method: string }, schema: unknown, options?: object) =>
          message.method.startsWith('events/')
            ? await observe(activity.getStore(), message.method, () =>
                request(message, schema, { timeout: getRequestTimeoutMillis(), ...options })
              )
            : await request(message, schema, options)) as typeof client.request;
        super.setup(ctx);
      }
    })();
  }

  /** Call from the SDK client's `onerror`, where the SDK reports the errors it retries. */
  noteError(error: Error): void {
    const store = this.activity.getStore();
    const retried = store && retriedErrorOf(error);
    if (store && retried !== undefined) store.retriedError = retried;
  }

  async list(): Promise<EventDescriptor[]> {
    try {
      return (await this.extension.list()).events;
    } catch (error) {
      throw toMcpcError(error, 'Failed to list events');
    }
  }

  /**
   * What arrived since `request.cursor` (or an empty answer with the current cursor, when
   * there is none). With `request.wait`, waits for at least one event. Running out of
   * `timeoutMillis` is an error only while the server has not answered at all. `signal`
   * ends the wait early.
   */
  async poll(
    request: EventsRequest & { wait?: boolean },
    timeoutMillis: number,
    signal?: AbortSignal
  ): Promise<PollEventsOutcome> {
    const activity: SubscriptionActivity = { pendingPolls: 0, hasMore: false };
    try {
      return await this.activity.run(activity, () =>
        this.pollWithin(request, Date.now() + timeoutMillis, activity, signal)
      );
    } catch (error) {
      throw toMcpcError(error, `Failed to get ${request.name} events`, request.name);
    }
  }

  private async pollWithin(
    request: EventsRequest & { wait?: boolean },
    deadline: number,
    activity: SubscriptionActivity,
    signal: AbortSignal | undefined
  ): Promise<PollEventsOutcome> {
    const options = subscribeOptions(request, () => {
      activity.hasGap = true;
    });
    // Polling fits better where the server has it: only its answers say that nothing is left
    const subscribing = this.extension
      .subscribe({ ...options, delivery: 'poll' })
      .catch((error: unknown) => {
        if (!(error instanceof NoCompatibleDeliveryModeError)) throw error;
        return this.extension.subscribe(options);
      });
    const subscription = await within(subscribing, deadline - Date.now());
    if (subscription === TIMED_OUT) {
      subscribing.then((late) => late.cancel()).catch(() => {});
      throw new NetworkError(
        `The server did not answer the request for ${request.name} events in time. ` +
          `Use --timeout to wait longer`
      );
    }

    // Cancelling ends the loop below
    const cancel = (): void => void subscription.cancel().catch(() => {});
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) cancel();
    try {
      if (activity.retriedError !== undefined) throw activity.retriedError;

      const isPoll = subscription.deliveryMode === 'poll';
      const events: EventOccurrence[] = [];
      const iterator = subscription[Symbol.asyncIterator]();
      let next = nextEvent(iterator);
      for (;;) {
        const leftMillis = deadline - Date.now();
        const quietMillis = isPoll
          ? POLL_SETTLE_MILLIS
          : events.length > 0
            ? PUSH_NEXT_EVENT_MILLIS
            : request.cursor !== undefined
              ? PUSH_FIRST_EVENT_MILLIS
              : POLL_SETTLE_MILLIS;
        const isWaiting = request.wait && events.length === 0;
        let result: IteratorResult<EventOccurrence> | typeof TIMED_OUT;
        try {
          result = await within(next, isWaiting ? leftMillis : Math.min(quietMillis, leftMillis));
        } catch (error) {
          // The events already here are good; asking again from their cursor shows the error
          if (events.length > 0) break;
          throw error;
        }
        if (result === TIMED_OUT) {
          const isFetching = activity.pendingPolls > 0 || activity.hasMore;
          if (isPoll && isFetching && Date.now() < deadline) continue;
          break;
        }
        if (result.done) break;
        events.push(result.value);
        // Asking for the next event is what moves the cursor past this one
        next = nextEvent(iterator);
        if (Date.now() >= deadline) break;
      }

      // The server could not be asked, which must not read as "no new events"
      if (events.length === 0 && isPoll && activity.retriedError !== undefined) {
        throw activity.retriedError;
      }
      return { events, cursor: subscription.cursor, ...(activity.hasGap && { truncated: true }) };
    } finally {
      signal?.removeEventListener('abort', cancel);
      await subscription.cancel();
    }
  }

  /**
   * Report events until `signal` aborts. Resolves then, and rejects when the server ends the
   * subscription or cannot be reached at the start; later interruptions are the SDK's to
   * recover from. The next event is taken only once `onUpdate` is done with the last one.
   */
  async stream(
    request: EventsRequest,
    onUpdate: (update: EventStreamUpdate) => void | Promise<void>,
    signal: AbortSignal
  ): Promise<void> {
    const activity: SubscriptionActivity = { pendingPolls: 0, hasMore: false };
    const options = subscribeOptions(request, () => void onUpdate({ type: 'gap' }));
    let isActive = false;
    try {
      await this.activity.run(activity, async () => {
        const subscription = await this.extension.subscribe(options);
        const cancel = (): void => void subscription.cancel().catch(() => {});
        signal.addEventListener('abort', cancel);
        try {
          if (signal.aborted) return;
          if (activity.retriedError !== undefined) throw activity.retriedError;
          isActive = true;
          await onUpdate({ type: 'active' });

          const iterator = subscription[Symbol.asyncIterator]();
          let next = nextEvent(iterator);
          for (;;) {
            const result = await next;
            if (result.done) return;
            // Asking for the next event first moves the subscription's cursor past this one.
            // Within a page of polled events it only moves at the end of the page.
            next = nextEvent(iterator);
            const event: EventOccurrence = result.value;
            const cursor = event.cursor ?? subscription.cursor;
            await onUpdate({ type: 'event', event: { ...event, cursor } });
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          await subscription.cancel();
        }
      });
    } catch (error) {
      if (signal.aborted) return;
      const what = isActive
        ? `The stream of ${request.name} events ended`
        : `Failed to get ${request.name} events`;
      throw toMcpcError(error, what, request.name);
    }
  }
}

function subscribeOptions(request: EventsRequest, onGap: () => void): SubscribeOptions {
  return {
    name: request.name,
    ...(request.arguments && { arguments: request.arguments }),
    ...(request.cursor !== undefined && { cursor: request.cursor }),
    ...(request.maxAgeMs !== undefined && { maxAgeMs: request.maxAgeMs }),
    onGap,
  };
}

/** The next event, or its error; one nobody waits for anymore must not crash the process. */
function nextEvent(
  iterator: AsyncIterator<EventOccurrence>
): Promise<IteratorResult<EventOccurrence>> {
  const next = iterator.next();
  next.catch(() => {});
  return next;
}

/** Settle like `promise`, or resolve to `TIMED_OUT` after `millis`. */
async function within<T>(promise: Promise<T>, millis: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, millis));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run one `events/*` request and record in `activity` how it went. */
async function observe(
  activity: SubscriptionActivity | undefined,
  method: string,
  send: () => Promise<unknown>
): Promise<unknown> {
  if (!activity || method !== 'events/poll') return await send();
  activity.pendingPolls += 1;
  activity.hasMore = false;
  try {
    const result = await send();
    activity.hasMore = (result as { hasMore?: boolean }).hasMore === true;
    activity.retriedError = undefined;
    return result;
  } finally {
    activity.pendingPolls -= 1;
  }
}

/** Explain an error of the SDK in mcpc's terms; its own errors pass through. */
function toMcpcError(error: unknown, what: string, eventName?: string): Error {
  if (error instanceof McpError) return error;
  const { message, cause, code } = error as Error & { code?: unknown };
  const details = { originalError: error };
  if (error instanceof NoCompatibleDeliveryModeError) {
    return new ServerError(
      `Event type ${eventName} is delivered only by webhook, which mcpc does not support yet`,
      details
    );
  }
  if (error instanceof EventsError && error.kind === 'notFound') {
    return new ServerError(
      `Event type not found: ${eventName}. Use events-list to see the ones the server has`,
      details
    );
  }
  if (error instanceof EventsError && error.kind === 'invalidParams') {
    return new ServerError(
      `The server rejected the request for ${eventName} events: ${message}. ` +
        `Use "events-get ${eventName}" to see its arguments`,
      details
    );
  }
  const isUnreachable =
    (error instanceof SdkError &&
      (code === SdkErrorCode.RequestTimeout || code === SdkErrorCode.ConnectionClosed)) ||
    // A request that got no answer: "fetch failed" on Node.js, a system error code on Bun
    message === 'fetch failed' ||
    (typeof code === 'string' && /^(E[A-Z]+|Connection[A-Z]\w*)$/.test(code));
  const reason =
    cause instanceof Error && cause.message ? `${message} (${cause.message})` : message;
  return new (isUnreachable ? NetworkError : ServerError)(`${what}: ${reason}`, details);
}
