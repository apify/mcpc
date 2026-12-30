/**
 * Events on the real SDK client, which mcpc relies on for the protocol: it must report a
 * failed first request to `onerror` in the way core/events.ts recognizes, and send every
 * request through the client's own `request`. A later SDK version that changes either fails
 * here. Push delivery is covered by the e2e suite, against a real server.
 */

import { InMemoryTransport, type TransportSendOptions } from '@modelcontextprotocol/client';
import { McpClient } from '../../../src/core/mcp-client.js';
import { NetworkError, ServerError } from '../../../src/lib/errors.js';
import { formatExceptionChain } from '../../../src/lib/logger.js';
import type { EventStreamUpdate } from '../../../src/lib/types.js';

type Params = { name?: string; cursor?: string | null; maxAgeMs?: number };
type Answer = { result: object } | { error: { code: number; message: string; data?: unknown } };

const EVENTS = 'io.modelcontextprotocol/events';

const descriptor = (name: string, delivery: string[]): object => ({
  name,
  delivery,
  inputSchema: {
    type: 'object',
    properties: { branch: { type: 'string', 'x-mcp-header': 'Branch' } },
  },
  payloadSchema: { type: 'object' },
});

const occurrence = (n: number): object => ({
  eventId: `e${n}`,
  name: 'build',
  timestamp: '2026-12-27T10:00:00Z',
  data: { n },
});

const page = (numbers: number[], cursor: string | null, more: object = {}): Answer => ({
  result: {
    resultType: 'complete',
    events: numbers.map(occurrence),
    cursor,
    nextPollMs: 1000,
    ...more,
  },
});

/** An McpClient on a server that answers `events/poll` with `onPoll` (or not at all). */
async function connected(
  onPoll: (params: Params) => Answer | undefined,
  {
    protocolVersion = '2026-07-28',
    extensions = { [EVENTS]: {} } as object,
    requestTimeoutMillis = 1500,
    onWebhook = undefined as
      ((method: string, params: Params, headers: unknown) => Answer) | undefined,
  } = {}
): Promise<{ client: McpClient; polls: Params[] }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const polls: Params[] = [];
  const serverInfo = { name: 'test', version: '1.0.0' };
  const capabilities = { extensions };
  serverTransport.onmessage = (raw): void => {
    const { id, method, params = {} } = raw as { id?: number; method?: string; params?: Params };
    if (id === undefined) return;
    let answer: Answer | undefined;
    if (method === 'initialize') {
      answer = { result: { protocolVersion, capabilities, serverInfo } };
    } else if (method === 'server/discover') {
      answer = {
        result: {
          resultType: 'complete',
          supportedVersions: [protocolVersion],
          capabilities,
          ttlMs: 0,
          cacheScope: 'private',
        },
      };
    } else if (method === 'events/list') {
      answer = {
        result: {
          resultType: 'complete',
          events: [descriptor('build', ['poll']), descriptor('hook', ['webhook'])],
        },
      };
    } else if (method === 'events/poll') {
      polls.push(params);
      answer = onPoll(params);
    } else if (method?.startsWith('events/')) {
      answer = onWebhook?.(method, params, headersById.get(id));
    }
    if (answer) void serverTransport.send({ jsonrpc: '2.0', id, ...answer } as never);
  };
  // The in-memory transport drops the headers, so note them on the way
  const headersById = new Map<unknown, unknown>();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options?: TransportSendOptions): Promise<void> => {
    if ('id' in message) headersById.set(message.id, options?.headers);
    return send(message, options as never);
  };
  await serverTransport.start();
  const client = new McpClient(
    { name: 'test', version: '0.0.0' },
    { protocolVersion, requestTimeoutMillis }
  );
  await client.connect(clientTransport);
  return { client, polls };
}

const ids = (events: { eventId: string }[]): string[] => events.map(({ eventId }) => eventId);

const SECRET = 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const HOOK = 'https://example.com/hook';

describe('McpClient.subscribeEvents and unsubscribeEvents', () => {
  /** A client on a server that gives every webhook request the same answer. */
  async function withWebhook(answer: Answer): Promise<{
    client: McpClient;
    requests: { method: string; params: unknown; headers: unknown }[];
  }> {
    const requests: { method: string; params: unknown; headers: unknown }[] = [];
    const { client } = await connected(() => undefined, {
      onWebhook: (method, params, headers) => {
        requests.push({ method, params, headers });
        return answer;
      },
    });
    return { client, requests };
  }

  const subscribed = {
    resultType: 'complete',
    id: 'sub_1',
    refreshBefore: '2026-12-28T10:00:00Z',
    cursor: 'c1',
  };

  it('sends the request with the headers its arguments call for', async () => {
    const { client, requests } = await withWebhook({ result: subscribed });
    const args = { branch: 'main', other: 1 };
    const result = await client.subscribeEvents({
      name: 'hook',
      arguments: args,
      url: HOOK,
      secret: SECRET,
      cursor: 'c0',
      maxAgeMs: 1000,
      ttlMs: null,
    });
    expect(result).toMatchObject({ id: 'sub_1', cursor: 'c1' });
    await client.unsubscribeEvents({ name: 'hook', arguments: args, url: HOOK });

    const headers = { 'Mcp-Param-Branch': 'main' };
    expect(requests).toMatchObject([
      {
        method: 'events/subscribe',
        params: {
          name: 'hook',
          arguments: args,
          delivery: { mode: 'webhook', url: HOOK, secret: SECRET },
          cursor: 'c0',
          maxAgeMs: 1000,
          ttlMs: null,
        },
        headers,
      },
      {
        method: 'events/unsubscribe',
        params: { name: 'hook', arguments: args, delivery: { url: HOOK } },
        headers,
      },
    ]);
  });

  it('refuses an event type that the server cannot send to a webhook', async () => {
    const { client, requests } = await withWebhook({ result: subscribed });
    const call = client.subscribeEvents({ name: 'build', url: HOOK, secret: SECRET });
    await expect(call).rejects.toThrow(/Use events-stream or events-poll/);
    expect(requests).toEqual([]);
  });

  it.each([
    [{ reason: 'challenge_failed' }, /has to know the secret before you subscribe/],
    [{ reason: 'timeout' }, /could not reach the webhook https:.*: timeout/],
  ])('explains that the webhook failed: %j', async (data, message) => {
    const { client } = await withWebhook({ error: { code: -32027, message: 'no', data } });
    await expect(
      client.subscribeEvents({ name: 'hook', url: HOOK, secret: SECRET })
    ).rejects.toThrow(message);
  });

  it('removes the secret from an error that quotes it', async () => {
    const { client } = await withWebhook({
      error: { code: -32602, message: `Bad secret ${SECRET}`, data: { got: SECRET } },
    });
    const error = await client
      .subscribeEvents({ name: 'hook', url: HOOK, secret: SECRET })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect((error as Error).message).toContain('Bad secret <redacted>');
    expect(formatExceptionChain(error as Error)).not.toContain(SECRET);
  });

  it('tells a missing subscription from other errors', async () => {
    const { client } = await withWebhook({ error: { code: -32023, message: 'gone' } });
    await expect(client.unsubscribeEvents({ name: 'hook', url: HOOK })).rejects.toMatchObject({
      message: expect.stringMatching(/may have expired/),
      details: { subscriptionNotFound: true },
    });
  });
});

describe('McpClient.pollEvents', () => {
  it('returns the current cursor and no events without a cursor', async () => {
    const { client, polls } = await connected(() => page([], 'c5'));
    expect(await client.pollEvents({ name: 'build' })).toEqual({ events: [], cursor: 'c5' });
    expect(polls).toHaveLength(1);
  });

  it('fetches every page and returns the cursor after the last one', async () => {
    const { client, polls } = await connected(({ cursor }) =>
      cursor === 'c0' ? page([1, 2], 'c2', { hasMore: true }) : page([3], 'c3')
    );
    const { events, cursor } = await client.pollEvents({ name: 'build', cursor: 'c0' });
    expect(ids(events)).toEqual(['e1', 'e2', 'e3']);
    expect(cursor).toBe('c3');
    expect(polls.map((poll) => poll.cursor)).toEqual(['c0', 'c2']);
  });

  it('passes maxAgeMs on and reports events the server no longer has', async () => {
    const { client, polls } = await connected(() => page([9], 'c9', { truncated: true }));
    const outcome = await client.pollEvents({ name: 'build', cursor: 'c0', maxAgeMs: 60_000 });
    expect(outcome.truncated).toBe(true);
    // The SDK adds the time that has passed since the call
    expect(polls[0]?.maxAgeMs).toBeGreaterThanOrEqual(60_000);
    expect(polls[0]?.maxAgeMs).toBeLessThan(61_000);
  });

  it('waits for the first event only when asked to', async () => {
    let count = 0;
    const { client } = await connected(() => (++count < 3 ? page([], 'c0') : page([1], 'c1')), {
      requestTimeoutMillis: 10_000,
    });
    expect((await client.pollEvents({ name: 'build', cursor: 'c0' })).events).toEqual([]);
    const { events, cursor } = await client.pollEvents({ name: 'build', cursor: 'c0', wait: true });
    expect(ids(events)).toEqual(['e1']);
    expect(cursor).toBe('c1');
  });

  it('is not an error when the wait runs out of time', async () => {
    const { client } = await connected(() => page([], 'c0'), { requestTimeoutMillis: 100 });
    expect(await client.pollEvents({ name: 'build', cursor: 'c0', wait: true })).toEqual({
      events: [],
      cursor: 'c0',
    });
  });

  it('stops waiting when the caller goes away', async () => {
    const { client } = await connected(() => page([], 'c0'), { requestTimeoutMillis: 60_000 });
    for (const signal of [AbortSignal.timeout(50), AbortSignal.abort()]) {
      const { events } = await client.pollEvents({ name: 'build', wait: true }, signal);
      expect(events).toEqual([]);
    }
  });

  it('fails when the server fails, though the SDK would retry', async () => {
    const { client } = await connected(() => ({ error: { code: -32603, message: 'boom' } }));
    await expect(client.pollEvents({ name: 'build', cursor: 'c0', wait: true })).rejects.toThrow(
      /Failed to get build events: .*boom/
    );
  });

  it('fails when the server does not answer in time', async () => {
    const { client } = await connected(() => undefined, { requestTimeoutMillis: 100 });
    await expect(client.pollEvents({ name: 'build' })).rejects.toThrow(NetworkError);
  });

  it('returns the first page when the next one fails', async () => {
    const { client } = await connected(({ cursor }) =>
      cursor === 'c0'
        ? page([1, 2], 'c2', { hasMore: true })
        : { error: { code: -32603, message: 'boom' } }
    );
    const { events, cursor } = await client.pollEvents({ name: 'build', cursor: 'c0' });
    expect(ids(events)).toEqual(['e1', 'e2']);
    expect(cursor).toBe('c2');
  });

  it('explains an unknown event type and refused arguments', async () => {
    const { client } = await connected(({ name }) => ({
      error:
        name === 'build'
          ? { code: -32602, message: 'branch must be a string' }
          : { code: -32023, message: 'NotFound' },
    }));
    await expect(client.pollEvents({ name: 'build' })).rejects.toThrow(
      /branch must be a string.*"events-get build"/
    );
    await expect(client.pollEvents({ name: 'nope' })).rejects.toThrow(
      /Event type not found: nope\. Use events-list/
    );
  });

  it('refuses an event type delivered only by webhook', async () => {
    const { client } = await connected(() => page([], 'c0'));
    await expect(client.pollEvents({ name: 'hook' })).rejects.toThrow(/Use events-subscribe/);
  });
});

describe('McpClient.streamEvents', () => {
  it('reports events with a cursor until it is stopped', async () => {
    const { client } = await connected(({ cursor }) =>
      cursor === 'c0' ? page([1, 2], 'c2') : page([], 'c2')
    );
    const updates: EventStreamUpdate[] = [];
    const controller = new AbortController();
    await client.streamEvents(
      { name: 'build', cursor: 'c0' },
      (update) => {
        updates.push(update);
        if (updates.length === 3) controller.abort();
      },
      controller.signal
    );
    expect(updates[0]).toEqual({ type: 'active' });
    expect(updates.slice(1)).toMatchObject([
      // Continuing from within a page repeats the page, never skips the rest of it
      { type: 'event', event: { eventId: 'e1', cursor: 'c0' } },
      { type: 'event', event: { eventId: 'e2', cursor: 'c2' } },
    ]);
  });

  it('fails when the first request fails', async () => {
    const { client } = await connected(() => ({ error: { code: -32603, message: 'boom' } }));
    const updates: EventStreamUpdate[] = [];
    await expect(
      client.streamEvents(
        { name: 'build' },
        (update) => void updates.push(update),
        new AbortController().signal
      )
    ).rejects.toThrow(/Failed to get build events: .*boom/);
    expect(updates).toEqual([]);
  });
});

describe('events availability', () => {
  it('lists the event types the server sent', async () => {
    const { client } = await connected(() => undefined);
    expect((await client.listEvents()).map(({ name }) => name)).toEqual(['build', 'hook']);
  });

  it('refuses a server that does not declare the extension', async () => {
    const { client } = await connected(() => undefined, { extensions: {} });
    await expect(client.listEvents()).rejects.toThrow(ServerError);
    await expect(client.listEvents()).rejects.toThrow(/does not declare/);
  });

  it('refuses an older protocol version, even if the server declares the extension', async () => {
    const { client, polls } = await connected(() => undefined, { protocolVersion: '2025-11-25' });
    await expect(client.pollEvents({ name: 'build' })).rejects.toThrow(/needs MCP 2026-07-28/);
    expect(polls).toEqual([]);
  });
});
