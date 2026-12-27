/**
 * Event types of the 2026-07-28 test server (opt-in via WITH_EVENTS), one for each way a
 * server can deliver events. mcpc must make all of them but the last work the same.
 *
 *   build.finished - polling and push; past events can be replayed, two per page
 *   poll.only      - as above, polling only
 *   push.only      - as above, push only
 *   live.only      - push only, and past events are not kept (the cursor is always null)
 *   webhook.only   - webhook only
 *
 * Events happen when a suite asks for them: POST /control/emit-event?type=...&data={...}
 */

import { fromJsonSchema } from '@modelcontextprotocol/server';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';

type BuildData = { buildId: string; branch?: string; status?: string };
type LoggedEvent = { eventId: string; timestamp: string; data: BuildData };

const PAGE_SIZE = 2;
const NEXT_POLL_MILLIS = 200;

const inputSchema = fromJsonSchema<{ branch?: string }>({
  type: 'object',
  properties: { branch: { type: 'string', description: 'Only builds of this branch' } },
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
}

export function createTestEvents(): TestEvents {
  const extension = new EventsExtension({
    checkIntervalMs: NEXT_POLL_MILLIS,
    webhookTtlMs: 60_000,
    webhookSender: () => Promise.resolve({ status: 200 }),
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

  return {
    extension,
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
