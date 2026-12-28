/**
 * Event types of the 2026-07-28 test server (opt-in via WITH_EVENTS), one for each way a
 * server can deliver events. mcpc must make polling and streaming work the same on all of
 * them but the last.
 *
 *   build.finished - every way of delivery; past events can be replayed, two per page
 *   poll.only      - as above, polling only
 *   push.only      - as above, push only
 *   live.only      - push only, and past events are not kept (the cursor is always null)
 *   webhook.only   - webhook only
 *
 * Events happen when a suite asks for them: POST /control/emit-event?type=...&data={...}
 *
 * The server also plays the user's webhook, at /webhook/<anything>. It accepts only what is
 * signed with a secret it was given before: POST /control/add-webhook-secret?secret=...
 * What it has received is at /control/webhook-events.
 */

import { verifyWebhookRequest } from '@modelcontextprotocol/client/ext/events';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';

type BuildData = { buildId: string; branch?: string; status?: string };
type LoggedEvent = { eventId: string; timestamp: string; data: BuildData };

const PAGE_SIZE = 2;
const NEXT_POLL_MILLIS = 200;

const inputSchema = fromJsonSchema<{ branch?: string }>({
  type: 'object',
  properties: {
    branch: {
      type: 'string',
      description: 'Only builds of this branch',
      // Requests have to repeat it in the Mcp-Param-Branch header
      'x-mcp-header': 'Branch',
    },
  },
  additionalProperties: false,
});
const payloadSchema = fromJsonSchema<BuildData>({
  type: 'object',
  properties: {
    buildId: { type: 'string' },
    branch: { type: 'string' },
    status: { type: 'string', enum: ['passed', 'failed'] },
  },
  required: ['buildId'],
});

export interface TestEvents {
  extension: EventsExtension;
  /** Returns false for an unknown event type. `ageMillis` dates the event back. */
  emit(type: string, data: BuildData, ageMillis: number): boolean;
  /** Forget the events before the newest one, so that older cursors have a gap. */
  forgetOldEvents(): void;
  webhook: {
    addSecret(secret: string): void;
    receive(request: Request): Promise<Response>;
    /** The events received so far, with the path they were sent to. */
    received: { path: string; data: unknown }[];
  };
}

export function createTestEvents(port: number): TestEvents {
  const extension = new EventsExtension({
    checkIntervalMs: NEXT_POLL_MILLIS,
    webhookTtlMs: 60_000,
    trustedOrigins: [`http://localhost:${port}`],
    webhookSender: async ({ url, headers, body, signal }) => {
      try {
        const response = await fetch(url, { method: 'POST', headers, body, signal });
        return { status: response.status, body: await response.text() };
      } catch {
        return { error: 'connection_refused' };
      }
    },
    getPrincipal: () => 'e2e-user',
  });
  const logs: Record<string, LoggedEvent[]> = {};
  let firstKept = 0;

  const registerReplayable = (
    name: string,
    delivery: { poll?: false; push?: false; webhook?: false }
  ): void => {
    const log: LoggedEvent[] = (logs[name] = []);
    extension.registerEvent(name, {
      description: `A build has finished (${name}).`,
      inputSchema,
      payloadSchema,
      delivery,
      // The cursor is the number of events before it
      check: (ctx, args, cursor) => {
        const from = cursor === null ? log.length : Number(cursor.replace('c_', ''));
        const start = Math.max(from, Math.min(firstKept, log.length));
        const end = Math.min(log.length, start + PAGE_SIZE);
        const oldest = ctx.maxAgeMs === undefined ? 0 : Date.now() - ctx.maxAgeMs;
        return {
          events: log
            .slice(start, end)
            .filter(({ data }) => !args.branch || data.branch === args.branch)
            .filter(({ timestamp }) => Date.parse(timestamp) >= oldest),
          cursor: `c_${end}`,
          hasMore: end < log.length,
          truncated: start > from,
          nextPollMs: NEXT_POLL_MILLIS,
        };
      },
    });
  };
  registerReplayable('build.finished', {});
  registerReplayable('poll.only', { push: false, webhook: false });
  registerReplayable('push.only', { poll: false, webhook: false });
  registerReplayable('webhook.only', { poll: false, push: false });

  const live = extension.registerEvent('live.only', {
    emitOnly: true,
    replay: false,
    description: 'A build has finished (live.only).',
    inputSchema,
    payloadSchema,
    delivery: { poll: false, webhook: false },
    match: (_ctx, { data }, args) => !args.branch || data.branch === args.branch,
  });

  const pendingSecrets = new Set<string>();
  const secretsById = new Map<string, Set<string>>();
  const received: TestEvents['webhook']['received'] = [];
  const receive = async (request: Request): Promise<Response> => {
    const verified = await verifyWebhookRequest(request, {
      forSubscription: (id) => [...(secretsById.get(id) ?? [])],
      pending: () => pendingSecrets,
    });
    if (verified.kind === 'verification') {
      const { subscriptionId, secret } = verified;
      secretsById.set(subscriptionId, (secretsById.get(subscriptionId) ?? new Set()).add(secret));
    }
    if ('response' in verified) return verified.response;
    if (verified.kind === 'event') {
      received.push({ path: new URL(request.url).pathname, data: verified.event.data });
    }
    return new Response(null, { status: 200 });
  };

  return {
    extension,
    webhook: { addSecret: (secret) => void pendingSecrets.add(secret), receive, received },
    emit(type, data, ageMillis) {
      if (type === 'live.only') {
        void live.emit({ data });
        return true;
      }
      const log = logs[type];
      if (!log) return false;
      const timestamp = new Date(Date.now() - ageMillis).toISOString();
      log.push({ eventId: `${type}-${log.length + 1}`, timestamp, data });
      return true;
    },
    forgetOldEvents() {
      firstKept = Math.max(...Object.values(logs).map((log) => log.length)) - 1;
    },
  };
}
