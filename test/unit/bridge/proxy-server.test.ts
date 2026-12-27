/**
 * Unit tests for the proxy MCP server's DNS-rebinding protections.
 *
 * A malicious web page can point an attacker-controlled hostname at 127.0.0.1
 * and drive the proxy (and the authenticated upstream session) from the user's
 * browser. Requests forged that way arrive with a non-local Host and/or Origin
 * header, so the proxy must reject them with 403.
 */

import http from 'http';
import type { AddressInfo } from 'net';
import { ProtocolError } from '@modelcontextprotocol/client';
import { ProxyServer } from '../../../src/bridge/proxy-server.js';
import { McpClient } from '../../../src/core/mcp-client.js';
import { NetworkError, ServerError } from '../../../src/lib/errors.js';

const onWindows = process.platform === 'win32';

/** Minimal upstream client stub — handlers are never invoked in these tests. */
const stubClient = {} as unknown as McpClient;

function request(options: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/health',
        headers: options.headers ?? {},
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/** Find a free TCP port by binding to 0 and releasing it. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(onWindows)('ProxyServer Host/Origin validation', () => {
  let proxy: ProxyServer;
  let port: number;

  beforeAll(async () => {
    port = await freePort();
    proxy = new ProxyServer({
      host: '127.0.0.1',
      port,
      client: stubClient,
      sessionName: '@test',
      version: '0.0.0-test',
    });
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
  });

  it('accepts requests with a loopback Host header', async () => {
    const res = await request({ port });
    expect(res.status).toBe(200);
    expect(res.body).toContain('ok');
  });

  it('rejects requests with a non-local Host header (DNS rebinding)', async () => {
    const res = await request({ port, headers: { Host: 'attacker.example.com' } });
    expect(res.status).toBe(403);
    expect(res.body).toContain('Host');
  });

  it('rejects non-local Host with port suffix', async () => {
    const res = await request({ port, headers: { Host: `rebind.evil:${port}` } });
    expect(res.status).toBe(403);
  });

  it('rejects requests with a non-local Origin header', async () => {
    const res = await request({
      port,
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('Origin');
  });

  it('accepts requests with a loopback Origin header', async () => {
    const res = await request({
      port,
      headers: { Host: `127.0.0.1:${port}`, Origin: 'http://localhost:5173' },
    });
    expect(res.status).toBe(200);
  });

  it('requires MCP-Session-Id for non-POST MCP requests', async () => {
    const res = await request({ port, path: '/' });
    expect(res.status).toBe(400);
  });

  it('returns 404 for an unknown session ID', async () => {
    const res = await request({
      port,
      path: '/',
      headers: { 'mcp-session-id': 'nonexistent-session' },
    });
    expect(res.status).toBe(404);
  });
});

describe.skipIf(onWindows)('ProxyServer bearer token', () => {
  let proxy: ProxyServer;
  let port: number;

  beforeAll(async () => {
    port = await freePort();
    proxy = new ProxyServer({
      host: '127.0.0.1',
      port,
      client: stubClient,
      sessionName: '@test',
      version: '0.0.0-test',
      bearerToken: 'correct-token',
    });
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
  });

  const get = (authorization?: string): Promise<{ status: number; body: string }> =>
    request({ port, path: '/', headers: authorization ? { authorization } : {} });

  it('rejects a request without a bearer token', async () => {
    expect((await get()).status).toBe(401);
  });

  it('rejects a wrong token, including a prefix or an extension of the right one', async () => {
    expect((await get('Bearer wrong-token-1')).status).toBe(403);
    expect((await get('Bearer correct-toke')).status).toBe(403);
    expect((await get('Bearer correct-token-and-more')).status).toBe(403);
  });

  it('lets the right token through to the MCP handler', async () => {
    // No MCP-Session-Id on a GET: 400 from the MCP handler, past the token check.
    expect((await get('Bearer correct-token')).status).toBe(400);
  });
});

describe.skipIf(onWindows)('ProxyServer errors', () => {
  const client = new McpClient({ name: 'test', version: '0.0.0-test' });
  let proxy: ProxyServer;
  let url: string;
  let sessionId: string;

  async function post(message: object): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
  }

  /** The `error` a proxy client gets for a tool call that fails with `failure` upstream. */
  async function errorFor(failure: Error): Promise<unknown> {
    vi.spyOn(client, 'callTool').mockRejectedValueOnce(failure);
    const response = await post({ id: 1, method: 'tools/call', params: { name: 'pay' } });
    const data = (await response.text()).split('\n').find((line) => line.startsWith('data: {'));
    return (JSON.parse(data!.slice('data: '.length)) as { error: unknown }).error;
  }

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}/`;
    sessionId = '';
    proxy = new ProxyServer({
      host: '127.0.0.1',
      port,
      client,
      sessionName: '@test',
      version: '0.0.0-test',
    });
    await proxy.start();
    const response = await post({
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    sessionId = response.headers.get('mcp-session-id')!;
    await response.text();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await proxy.stop();
  });

  it("passes on the server's JSON-RPC error as the server sent it", async () => {
    const data = { elicitations: [{ mode: 'url', url: 'https://example.com/pay' }] };
    const originalError = new ProtocolError(-32042, 'Payment needed', data);
    const failure = new ServerError('Failed to call tool pay: Payment needed', { originalError });

    await expect(errorFor(failure)).resolves.toEqual({
      code: -32042,
      message: 'Payment needed',
      data,
    });
  });

  it('answers other failures with an internal error, not with an mcpc exit code', async () => {
    await expect(errorFor(new NetworkError('Connection lost'))).resolves.toEqual({
      code: -32603,
      message: 'Connection lost',
    });
  });
});
