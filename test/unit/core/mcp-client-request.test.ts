/**
 * McpClient.request against the real SDK client.
 *
 * Returning a result verbatim relies on SDK internals (the next message ID and the
 * `_onresponse` seam), so this suite drives the real SDK client over a scripted transport
 * and fails if a later SDK version changes them.
 */

import { InMemoryTransport, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { McpClient } from '../../../src/core/mcp-client.js';
import { ClientError, RpcError, ServerError } from '../../../src/lib/errors.js';

type Message = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
};
type Answer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

const VERSIONS = ['2025-11-25', '2026-07-28'] as const;

/** An McpClient connected to a server that answers each method with a scripted response. */
async function connected(
  protocolVersion: (typeof VERSIONS)[number],
  answers: Record<string, Answer>
): Promise<{ client: McpClient; clientTransport: InMemoryTransport; received: Message[] }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const received: Message[] = [];
  const serverInfo = { name: 'test', version: '1.0.0' };
  const handshake: Record<string, Answer> = {
    initialize: { result: { protocolVersion, capabilities: { tools: {} }, serverInfo } },
    'server/discover': {
      result: {
        resultType: 'complete',
        supportedVersions: [protocolVersion],
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      },
    },
  };
  serverTransport.onmessage = (raw): void => {
    const message = raw as Message;
    received.push(message);
    const answer = { ...handshake, ...answers }[message.method ?? ''];
    if (message.id === undefined || !answer) return;
    void serverTransport.send({ jsonrpc: '2.0', id: message.id, ...answer } as never);
  };
  await serverTransport.start();
  const client = new McpClient(
    { name: 'test', version: '0.0.0' },
    { protocolVersion, requestTimeoutMillis: 200 }
  );
  await client.connect(clientTransport);
  return { client, clientTransport, received };
}

describe.each(VERSIONS)('McpClient.request on %s', (version) => {
  it('sends the method and params and returns the result untouched', async () => {
    const result = { resultType: 'complete', hits: [1, 2], ttlMs: 5, _meta: { a: 1 } };
    const { client, received } = await connected(version, { 'acme/search': { result } });

    expect(await client.request('acme/search', { query: 'hello' })).toEqual(result);
    const sent = received.find((m) => m.method === 'acme/search');
    expect(sent?.params).toMatchObject({ query: 'hello' });
  });

  it.each([
    ['a result type the SDK does not know', { resultType: 'acme', x: 1 }],
    ['a task', { resultType: 'task', taskId: 't1', status: 'working' }],
    ['a request for input', { resultType: 'input_required', requestState: 's' }],
    ['no result type', { x: 1 }],
  ])('returns %s as is', async (_name, result) => {
    const { client } = await connected(version, { 'acme/run': { result } });
    expect(await client.request('acme/run')).toEqual(result);
  });

  it('returns a core method result that breaks its schema', async () => {
    const { client } = await connected(version, { 'tools/list': { result: { tools: 'none' } } });
    expect(await client.request('tools/list')).toEqual({ tools: 'none' });
  });

  it('matches concurrent answers to their requests', async () => {
    const { client } = await connected(version, {
      'acme/a': { result: { is: 'a' } },
      'acme/b': { result: { is: 'b' } },
    });
    expect(await Promise.all([client.request('acme/a'), client.request('acme/b')])).toEqual([
      { is: 'a' },
      { is: 'b' },
    ]);
  });

  it('throws an RpcError with the code, message and data of a JSON-RPC error', async () => {
    const error = { code: -32050, message: 'Nope', data: { why: 'because' } };
    const { client } = await connected(version, { 'acme/fail': { error } });

    const failure = await client.request('acme/fail').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(RpcError);
    expect((failure as RpcError).code).toBe(2);
    expect((failure as RpcError).message).toContain('-32050');
    expect((failure as RpcError).rpcError).toEqual(error);
  });

  it('keeps the method out of a timeout error, which the bridge scans for auth failures', async () => {
    const { client } = await connected(version, {});
    const failure = await client.request('acme/unauthorized').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ServerError);
    expect(failure).not.toBeInstanceOf(RpcError);
    expect((failure as Error).message).not.toContain('unauthorized');
  });

  it('refuses an unsafe method without sending anything', async () => {
    const { client, received } = await connected(version, { 'tools/call': { result: {} } });
    await expect(client.request('tools/call', { name: 'x' })).rejects.toThrow(ClientError);
    expect(received.some((m) => m.method === 'tools/call')).toBe(false);
  });
});

describe('McpClient.request with a JSON-RPC error in an HTTP error response', () => {
  const body = { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } };

  /** Make the transport fail the way the SDK's HTTP transport does for an error status. */
  async function failing(
    version: (typeof VERSIONS)[number],
    status: number,
    text: string
  ): Promise<unknown> {
    const { client, clientTransport } = await connected(version, {});
    clientTransport.send = async (): Promise<void> => {
      throw new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        `Error POSTing to endpoint: ${text}`,
        { status, statusText: '', text }
      );
    };
    return client.request('acme/run').catch((e: unknown) => e);
  }

  it('decodes the 404 of a 2026-07-28 server for an unknown method', async () => {
    const failure = await failing('2026-07-28', 404, JSON.stringify(body));
    expect(failure).toBeInstanceOf(RpcError);
    expect((failure as RpcError).rpcError).toEqual(body.error);
  });

  it.each([
    ['2026-07-28', 401, JSON.stringify(body)],
    ['2026-07-28', 403, JSON.stringify(body)],
    ['2026-07-28', 404, '<html>Not Found</html>'],
    ['2026-07-28', 404, 'null'],
    // On older connections 404 means the session has expired
    ['2025-11-25', 404, JSON.stringify(body)],
  ] as const)('keeps an HTTP error on %s with status %i: %s', async (version, status, text) => {
    const failure = await failing(version, status, text);
    expect(failure).toBeInstanceOf(ServerError);
    expect(failure).not.toBeInstanceOf(RpcError);
  });
});

it('refuses a core method the negotiated protocol version does not have', async () => {
  const { client, received } = await connected('2026-07-28', { ping: { result: {} } });
  await expect(client.request('ping')).rejects.toThrow(/not supported/);
  expect(received.some((m) => m.method === 'ping')).toBe(false);
});
