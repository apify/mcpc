/**
 * McpClient answering elicitations, against the real SDK client.
 *
 * mcpc overrides SDK internals here (`_resolveNonCompleteResult`, `_wrapHandler`), so this
 * drives the real SDK over a scripted transport and fails when a later version changes them.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { buildClientCapabilities } from '../../../src/core/capabilities.js';
import {
  InputFlow,
  type ElicitationHandler,
  type ElicitationRequest,
} from '../../../src/core/input-flow.js';
import { McpClient } from '../../../src/core/mcp-client.js';
import type { ElicitAnswer } from '../../../src/lib/types.js';

type Params = Record<string, unknown>;
type Message = { id?: number | string; method?: string; params?: Params; result?: unknown };
/** Scripted answer to a request of the client: a result, or an error. */
type Respond = (params: Params, message: Message) => unknown;

const LEGACY = '2025-11-25';
const MODERN = '2026-07-28';
const ACCEPT: ElicitAnswer = { action: 'accept', content: { name: 'Ann' } };
const DONE = { resultType: 'complete', content: [{ type: 'text', text: 'done' }] };
const FORM = {
  mode: 'form',
  message: 'Who are you?',
  requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
};
const URL_STEP = { mode: 'url', message: 'Log in', url: 'https://a.example/login' };

const needs = (requests: Record<string, Params>, requestState?: string): unknown => ({
  resultType: 'input_required',
  ...(requestState !== undefined && { requestState }),
  inputRequests: Object.fromEntries(
    Object.entries(requests).map(([key, params]) => [key, { method: 'elicitation/create', params }])
  ),
});

async function connect(
  protocolVersion: string,
  methods: Record<string, Respond>,
  elicitationHandler?: ElicitationHandler
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const received: Message[] = [];
  const serverInfo = { name: 'test', version: '1.0.0' };
  const capabilities = { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } };
  const handshake: Record<string, Respond> = {
    initialize: () => ({ protocolVersion, capabilities, serverInfo }),
    'server/discover': () => ({
      resultType: 'complete',
      supportedVersions: [protocolVersion],
      capabilities,
      ttlMs: 0,
      cacheScope: 'private',
    }),
  };
  const send = (message: unknown): void => void serverTransport.send(message as never);
  serverTransport.onmessage = (raw): void => {
    const message = raw as Message;
    received.push(message);
    const respond = { ...handshake, ...methods }[message.method ?? ''];
    if (message.id === undefined || !respond) return;
    // From a timer created here, so that no async context of the client reaches its handler:
    // that is how messages of a stdio server arrive
    setImmediate(() => {
      const result = respond(message.params ?? {}, message);
      if (result !== undefined) send({ jsonrpc: '2.0', id: message.id, result });
    });
  };
  await serverTransport.start();
  const client = new McpClient(
    { name: 'test', version: '0.0.0' },
    {
      protocolVersion,
      capabilities: buildClientCapabilities({ elicitation: elicitationHandler !== undefined }),
      ...(elicitationHandler && { elicitationHandler }),
    }
  );
  await client.connect(clientTransport);
  const callParams = (): Params[] =>
    received.filter((m) => m.method === 'tools/call').map((m) => m.params!);
  return { client, received, send, callParams };
}

/** Records what the handler is asked, and answers with `answers` in turn (the last repeats). */
function recorder(...answers: Array<ElicitAnswer | 'unattended'>) {
  const asked: ElicitationRequest[] = [];
  const handler: ElicitationHandler = async (request) => {
    asked.push(request);
    return answers[Math.min(asked.length, answers.length) - 1]!;
  };
  return { asked, handler };
}

describe('capability', () => {
  it.each([LEGACY, MODERN])('is declared on %s only with a handler', async (version) => {
    const on = await connect(version, {}, recorder(ACCEPT).handler);
    expect((await on.client.getServerDetails()).clientCapabilities?.elicitation).toEqual({
      form: {},
      url: {},
    });
    const off = await connect(version, {});
    expect((await off.client.getServerDetails()).clientCapabilities).not.toHaveProperty(
      'elicitation'
    );
  });
});

describe('a server-initiated request (2025-11-25)', () => {
  /** A tools/call during which the server sends elicitation/create, and returns the answer. */
  async function callThatAsks(params: Params, handler: ElicitationHandler) {
    let callId: number | string | undefined;
    const { client, received, send } = await connect(
      LEGACY,
      {
        'tools/call': (_params, message) => {
          callId = message.id;
          send({ jsonrpc: '2.0', id: 'ask', method: 'elicitation/create', params });
        },
      },
      handler
    );
    const result = client.callTool('t');
    const reply = await vi.waitFor(() => {
      const message = received.find((m) => m.id === 'ask');
      if (!message) throw new Error('no answer yet');
      return message;
    });
    send({ jsonrpc: '2.0', id: callId, result: DONE });
    await result;
    return reply;
  }

  it('is answered by the handler', async () => {
    const { asked, handler } = recorder(ACCEPT);
    const meta = { 'io.modelcontextprotocol/related-task': { taskId: 't1' } };
    const reply = await callThatAsks({ ...FORM, _meta: meta }, handler);
    expect(reply.result).toEqual(ACCEPT);
    expect(asked[0]).toMatchObject({ params: { ...FORM, _meta: meta } });
    expect(asked[0]!.flow).toBeUndefined();
  });

  it('reaches the handler even with a field type the SDK does not know', async () => {
    const { asked, handler } = recorder({ action: 'decline' });
    const odd = { ...FORM, requestedSchema: { type: 'object', properties: { a: { type: 'x' } } } };
    expect((await callThatAsks(odd, handler)).result).toEqual({ action: 'decline' });
    expect(asked[0]!.params).toMatchObject(odd);
  });

  it('is declined when nobody is there', async () => {
    const reply = await callThatAsks(FORM, recorder('unattended').handler);
    expect(reply.result).toEqual({ action: 'decline' });
  });
});

describe('an input_required result (2026-07-28)', () => {
  it('is answered by repeating the request with its state', async () => {
    const { asked, handler } = recorder(ACCEPT);
    const { client, callParams } = await connect(
      MODERN,
      {
        'tools/call': ({ inputResponses }) =>
          inputResponses ? DONE : needs({ who: FORM }, 'opaque'),
      },
      handler
    );
    expect(await client.callTool('t', { a: 1 })).toMatchObject({ content: DONE.content });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ params: FORM, flow: { timeoutMillis: 60_000 } });
    expect(callParams()[1]).toMatchObject({
      name: 't',
      arguments: { a: 1 },
      requestState: 'opaque',
      inputResponses: { who: ACCEPT },
    });
  });

  it('works for resources and prompts too', async () => {
    const { asked, handler } = recorder(ACCEPT);
    const contents = [{ uri: 'a://b', text: 'x' }];
    const ask =
      (result: Params): Respond =>
      ({ inputResponses }) =>
        inputResponses ? { resultType: 'complete', ...result } : needs({ who: FORM });
    const { client } = await connect(
      MODERN,
      {
        'resources/read': ask({ contents, ttlMs: 0, cacheScope: 'private' }),
        'prompts/get': ask({ messages: [] }),
      },
      handler
    );
    expect(await client.readResource('a://b')).toMatchObject({ contents });
    expect(await client.getPrompt('p')).toMatchObject({ messages: [] });
    expect(asked).toHaveLength(2);
  });

  it('runs the handler in the async context of the caller', async () => {
    const context = new AsyncLocalStorage<string>();
    const seen: string[] = [];
    const { client } = await connect(
      MODERN,
      {
        'tools/call': ({ inputResponses, name }) =>
          inputResponses ? DONE : needs({ who: { ...FORM, message: name } }),
      },
      async ({ params }) => {
        seen.push(`${String(params.message)} asked in ${context.getStore()}`);
        return ACCEPT;
      }
    );
    await Promise.all(
      ['a', 'b'].map((name) => context.run(`call ${name}`, () => client.callTool(name)))
    );
    expect(seen.sort()).toEqual(['a asked in call a', 'b asked in call b']);
  });

  it('reaches the handler even with a field type the SDK does not know', async () => {
    const odd = { ...FORM, requestedSchema: { type: 'object', properties: { a: { type: 'x' } } } };
    const { client, callParams } = await connect(
      MODERN,
      { 'tools/call': ({ inputResponses }) => (inputResponses ? DONE : needs({ who: odd })) },
      recorder({ action: 'decline' }).handler
    );
    await client.callTool('t');
    expect(callParams()[1]!.inputResponses).toEqual({ who: { action: 'decline' } });
  });

  it('asks as often as the server needs, but not forever', async () => {
    const { asked, handler } = recorder(ACCEPT);
    const { client } = await connect(MODERN, { 'tools/call': () => needs({ who: FORM }) }, handler);
    await expect(client.callTool('t')).rejects.toThrow(/asked for input more than 25 times/);
    expect(asked).toHaveLength(25);
  });

  it('gives up on a server that keeps the request open without asking', async () => {
    const { client } = await connect(
      MODERN,
      { 'tools/call': () => ({ resultType: 'input_required', requestState: 's' }) },
      recorder(ACCEPT).handler
    );
    await expect(client.callTool('t')).rejects.toThrow(/without asking for anything/);
  }, 15_000);

  it('is an error without a handler', async () => {
    const { client } = await connect(MODERN, { 'tools/call': () => needs({ who: FORM }) });
    await expect(client.callTool('t')).rejects.toThrow(/elicitation\/create/);
  });
});

describe('a task that needs input (2026-07-28)', () => {
  const task = (status: string, extra: Params = {}): Params => ({
    resultType: 'complete',
    taskId: 't1',
    status,
    createdAt: '2026-01-01T00:00:00Z',
    lastUpdatedAt: '2026-01-01T00:00:00Z',
    ttlMs: null,
    pollIntervalMs: 1,
    ...extra,
  });
  const inputRequests = { who: { method: 'elicitation/create', params: FORM } };

  /** A task that completes once it got an answer, a few polls later than acknowledged. */
  async function taskServer(handler?: ElicitationHandler, requests: Params = inputRequests) {
    const updates: Params[] = [];
    let pollsAfterUpdate = 0;
    const { client } = await connect(
      MODERN,
      {
        'tasks/get': () => {
          if (updates.length > 0) pollsAfterUpdate += 1;
          return pollsAfterUpdate > 2
            ? task('completed', { result: { content: DONE.content } })
            : task('input_required', { inputRequests: requests });
        },
        'tasks/update': (params) => {
          updates.push(params);
          return { resultType: 'complete' };
        },
      },
      handler
    );
    return { client, updates };
  }

  it('is answered once with tasks/update', async () => {
    const { asked, handler } = recorder(ACCEPT);
    const { client, updates } = await taskServer(handler);
    expect(await client.getTaskResult('t1')).toMatchObject({ content: DONE.content });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.flow).toEqual({ timeoutMillis: Infinity, taskId: 't1' });
    expect(updates).toMatchObject([{ taskId: 't1', inputResponses: { who: ACCEPT } }]);
  });

  it.each([
    ['nobody is there', recorder('unattended').handler, inputRequests, /run tasks-result t1/],
    ['elicitation is off', undefined, inputRequests, /connect it with --elicit/],
    [
      'it also wants something else',
      recorder(ACCEPT).handler,
      { ...inputRequests, llm: { method: 'sampling/createMessage', params: {} } },
      /it has no LLM/,
    ],
  ])('is left as it is when %s', async (_name, handler, requests, message) => {
    const { client, updates } = await taskServer(handler, requests);
    await expect(client.getTaskResult('t1')).rejects.toThrow(message);
    expect(updates).toEqual([]);
  });
});

describe('InputFlow with a browser step', () => {
  const { signal } = new AbortController();

  it('asks once, then says "accept" again until the server is satisfied', async () => {
    const { asked, handler } = recorder({ action: 'accept' });
    const flow = new InputFlow(handler, { timeoutMillis: 60_000, urlRecheckMillis: 1 });
    for (let i = 0; i < 50; i++) {
      flow.noteRound();
      expect(await flow.answer(URL_STEP, signal)).toEqual({ action: 'accept' });
    }
    expect(asked).toHaveLength(1);
  });

  it('asks again about another URL, or one that was declined', async () => {
    const { asked, handler } = recorder({ action: 'decline' }, { action: 'accept' });
    const flow = new InputFlow(handler, { timeoutMillis: 60_000, urlRecheckMillis: 1 });
    await flow.answer(URL_STEP, signal);
    await flow.answer(URL_STEP, signal);
    await flow.answer({ ...URL_STEP, url: 'https://a.example/other' }, signal);
    expect(asked).toHaveLength(3);
  });

  it('gives up after the timeout', async () => {
    const flow = new InputFlow(recorder({ action: 'accept' }).handler, { timeoutMillis: 0 });
    await flow.answer(URL_STEP, signal);
    await expect(flow.answer(URL_STEP, signal)).rejects.toThrow(/use --timeout to wait longer/);
  });

  it('stops waiting when the request is aborted', async () => {
    const controller = new AbortController();
    const flow = new InputFlow(recorder({ action: 'accept' }).handler, { timeoutMillis: 60_000 });
    await flow.answer(URL_STEP, controller.signal);
    const waiting = flow.answer(URL_STEP, controller.signal);
    controller.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
  });
});
