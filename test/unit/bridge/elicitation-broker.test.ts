/**
 * Unit tests for ElicitationBroker: whom it asks, and how every elicitation ends.
 */

import type { Socket } from 'net';
import { ElicitationBroker, type ElicitationScope } from '../../../src/bridge/elicitation.js';
import type { ElicitationRequest } from '../../../src/core/input-flow.js';
import type { ElicitAnswer, IpcMessage } from '../../../src/lib/types.js';
import { createNoOpLogger } from '../../../src/lib/logger.js';

const FORM = {
  mode: 'form',
  message: 'Who are you?',
  requestedSchema: {
    type: 'object',
    properties: { name: { type: 'string' }, age: { type: 'integer' } },
    required: ['name'],
  },
};
const URL_STEP = {
  mode: 'url',
  message: 'Log in',
  url: 'https://a.example/login',
  elicitationId: 'e1',
};
const forTask = (taskId: string): Record<string, unknown> => ({
  ...FORM,
  _meta: { 'io.modelcontextprotocol/related-task': { taskId } },
});

function setup() {
  const logs: string[] = [];
  const log = (message: string): void => void logs.push(message);
  const sent: Array<{ socket: Socket; message: IpcMessage }> = [];
  const broker = new ElicitationBroker({
    sendToSocket: (socket, message) => void sent.push({ socket, message }),
    logger: { ...createNoOpLogger(), debug: log, info: log, warn: log, error: log },
    getDefaultTimeoutMillis: () => 60_000,
  });
  const begin = (
    id: string,
    options: Partial<Parameters<ElicitationBroker['beginRequest']>[0]> = {}
  ): { socket: Socket; scope: ElicitationScope } => {
    const socket = options.socket ?? ({ name: id } as unknown as Socket);
    const elicit = { supported: true as const };
    return { socket, scope: broker.beginRequest({ id, elicit, ...options, socket }) };
  };
  const ask = (
    params: Record<string, unknown>,
    extra: Partial<ElicitationRequest> = {}
  ): Promise<ElicitAnswer | 'unattended'> =>
    broker.handle({ params, signal: new AbortController().signal, ...extra });
  /** The elicitations passed to CLIs: who was asked what. */
  const asked = () =>
    sent
      .filter(({ message }) => message.type === 'elicit-request')
      .map(({ message, socket }) => ({ id: message.id, socket, ...message.elicitRequest! }));
  const canceled = () =>
    sent
      .filter(({ message }) => message.type === 'elicit-cancel')
      .map(({ message }) => message.elicitCancel!.reason);
  const reply = (answer: ElicitAnswer, index = 0): void => {
    const { socket, elicitId } = asked()[index]!;
    broker.handleResponse(socket, { elicitId, ...answer });
  };
  return { broker, logs, begin, ask, asked, canceled, reply };
}

describe('whom the broker asks', () => {
  it('the only request in progress', async () => {
    const { begin, ask, asked, reply } = setup();
    begin('r1');
    const outcome = ask(FORM);
    expect(asked()).toMatchObject([{ id: 'r1', mode: 'form', message: 'Who are you?' }]);
    expect(asked()[0]!.requestedSchema).toEqual(FORM.requestedSchema);
    reply({ action: 'accept', content: { name: 'Ann' } });
    expect(await outcome).toEqual({ action: 'accept', content: { name: 'Ann' } });
  });

  it('the request whose async context the elicitation arrives in, among several', () => {
    const { begin, ask, asked } = setup();
    begin('r1');
    const { scope } = begin('r2');
    begin('r3');
    void scope.run(() => ask(FORM));
    expect(asked().map(({ id }) => id)).toEqual(['r2']);
  });

  it('the request that follows the task, whatever the context', () => {
    const { begin, ask, asked } = setup();
    const { scope: other } = begin('r1');
    begin('r2').scope.addTaskId('t1');
    void other.run(() => ask(forTask('t1')));
    expect(asked()).toMatchObject([{ id: 'r2', taskId: 't1' }]);
  });

  it('nobody when a task is followed by no request, even if one is in progress', async () => {
    const { begin, ask, asked, logs } = setup();
    begin('r1');
    expect(await ask(forTask('t1'))).toBe('unattended');
    expect(asked()).toEqual([]);
    expect(logs.join('\n')).toMatch(/Declined a form elicitation \(no command to ask\)/);
  });

  it('nobody when it could belong to either of two requests', async () => {
    const { begin, ask, asked } = setup();
    begin('r1');
    begin('r2');
    expect(await ask(FORM)).toBe('unattended');
    expect(asked()).toEqual([]);
  });

  it('nobody for a call of a proxy client, or while one could be the cause', async () => {
    const { broker, begin, ask, asked } = setup();
    begin('r1');
    expect(await broker.runExternal(() => ask(FORM))).toBe('unattended');

    let finish!: () => void;
    const external = broker.runExternal(() => new Promise<void>((resolve) => (finish = resolve)));
    expect(await ask(FORM)).toBe('unattended');
    finish();
    await external;

    void ask(FORM);
    expect(asked()).toHaveLength(1);
  });

  it('nobody for a 2026-07-28 request of the bridge itself', async () => {
    const { begin, ask, asked } = setup();
    begin('r1');
    expect(await ask(FORM, { flow: { timeoutMillis: 1 } })).toBe('unattended');
    expect(asked()).toEqual([]);
  });

  it('nobody when the CLI cannot answer, or the request is over', async () => {
    const { begin, ask } = setup();
    const { scope } = begin('old-cli', { elicit: undefined });
    expect(await ask(FORM)).toBe('unattended');
    scope.end();
    const { scope: ended } = begin('r1');
    ended.addTaskId('t1');
    ended.end();
    ended.addTaskId('t2');
    expect(await ask(FORM)).toBe('unattended');
    expect(await ask(forTask('t1'))).toBe('unattended');
    expect(await ask(forTask('t2'))).toBe('unattended');
  });

  it('nobody when it comes after its request has ended, even if another is in progress', async () => {
    const { begin, ask, asked } = setup();
    const { scope: timedOut } = begin('r1');
    const late = timedOut.run(async () => {
      await Promise.resolve();
      return await ask(FORM);
    });
    timedOut.end();
    begin('r2');
    expect(await late).toBe('unattended');
    expect(asked()).toEqual([]);
  });

  it('logs the fields or the URL it could not ask about, sanitized', async () => {
    const { ask, logs } = setup();
    await ask({ ...FORM, message: 'Hi\x1b[2J\nthere' });
    await ask(URL_STEP);
    expect(logs[0]).toContain('Message: "Hi there". Fields: name, age');
    expect(logs[1]).toContain('URL: https://a.example/login');
  });
});

describe('what the broker refuses to ask', () => {
  it.each([
    [
      'an unsupported field',
      { ...FORM, requestedSchema: { properties: { a: { type: 'object' } } } },
    ],
    ['no schema', { mode: 'form', message: 'x' }],
    ['a dangerous URL', { ...URL_STEP, url: 'javascript:alert(1)' }],
    ['an unknown mode', { ...FORM, mode: 'voice' }],
    ['a task-augmented elicitation', { ...FORM, task: {} }],
  ])('%s', async (_name, params) => {
    const { begin, ask, asked, logs } = setup();
    begin('r1');
    expect(await ask(params)).toEqual({ action: 'decline' });
    expect(asked()).toEqual([]);
    expect(logs[0]).toContain('Declined an elicitation');
  });

  it('more than a few at the same time', async () => {
    const { begin, ask, asked } = setup();
    begin('r1');
    for (let i = 0; i < 4; i++) void ask(FORM);
    expect(await ask(FORM)).toEqual({ action: 'decline' });
    expect(asked()).toHaveLength(4);
  });

  it('again and again on one request', async () => {
    const { begin, ask, asked, reply } = setup();
    begin('r1');
    for (let i = 0; i < 25; i++) {
      const outcome = ask(FORM);
      reply({ action: 'decline' }, i);
      await outcome;
    }
    expect(await ask(FORM)).toEqual({ action: 'decline' });
    expect(asked()).toHaveLength(25);
  });
});

describe('what the broker tells the CLI', () => {
  it('a deadline, but only when something times the request', () => {
    const { begin, ask, asked } = setup();
    const inSecs = (deadlineAt?: string): number | undefined =>
      deadlineAt ? Math.round((Date.parse(deadlineAt) - Date.now()) / 1000) : undefined;
    begin('r1', { timeoutMillis: 5_000 }).scope.run(() => void ask(FORM));
    begin('r2').scope.run(() => void ask(FORM));
    begin('r3', { isTask: true }).scope.run(() => void ask(FORM));
    const modern = { flow: { timeoutMillis: 7_000 } };
    begin('r4').scope.run(() => void ask(FORM, modern));
    begin('r5').scope.run(() => void ask(URL_STEP, modern));
    begin('r6').scope.run(
      () => void ask(URL_STEP, { flow: { timeoutMillis: Infinity, taskId: 't' } })
    );
    expect(asked().map(({ deadlineAt }) => inSecs(deadlineAt))).toEqual([
      5,
      60,
      undefined,
      undefined,
      7,
      undefined,
    ]);
    expect(asked().at(-1)).toMatchObject({ taskId: 't', url: URL_STEP.url });
  });
});

describe('how an elicitation ends', () => {
  it.each(['decline', 'cancel'] as const)('the user answers %s', async (action) => {
    const { begin, ask, reply } = setup();
    begin('r1');
    const outcome = ask(FORM);
    reply({ action, content: { name: 'ignored' } });
    expect(await outcome).toEqual({ action });
  });

  it('an answer that does not fit the form is declined, without logging it', async () => {
    const { begin, ask, reply, logs } = setup();
    begin('r1');
    const outcome = ask(FORM);
    reply({ action: 'accept', content: { name: 'Ann', age: 'secret' } });
    expect(await outcome).toEqual({ action: 'decline' });
    expect(logs.join('\n')).toContain('"age"');
    expect(logs.join('\n')).not.toContain('secret');
  });

  it('accepting a URL sends no content', async () => {
    const { begin, ask, reply } = setup();
    begin('r1');
    const outcome = ask(URL_STEP);
    reply({ action: 'accept', content: { token: 'x' } });
    expect(await outcome).toEqual({ action: 'accept' });
  });

  it('only the CLI that was asked can answer, and only once', async () => {
    const { broker, begin, ask, asked, reply } = setup();
    begin('r1');
    const outcome = ask(FORM);
    const { elicitId } = asked()[0]!;
    broker.handleResponse({} as Socket, { elicitId, action: 'cancel' });
    reply({ action: 'accept', content: { name: 'Ann' } });
    reply({ action: 'decline' });
    expect(await outcome).toEqual({ action: 'accept', content: { name: 'Ann' } });
  });

  it('the server withdraws it', async () => {
    const { begin, ask, canceled } = setup();
    begin('r1');
    const controller = new AbortController();
    const outcome = ask(FORM, { signal: controller.signal });
    controller.abort();
    expect(await outcome).toEqual({ action: 'cancel' });
    expect(canceled()).toEqual(['server-cancel']);
  });

  it('its request ends', async () => {
    const { begin, ask, canceled } = setup();
    const { scope } = begin('r1');
    const outcome = ask(FORM);
    scope.end();
    expect(await outcome).toEqual({ action: 'decline' });
    expect(canceled()).toEqual(['request-ended']);
  });

  it('the CLI disconnects, which leaves a task for somebody else to answer', async () => {
    const { broker, begin, ask, asked } = setup();
    const { socket } = begin('r1');
    const outcome = ask(FORM);
    broker.handleSocketClosed(socket);
    expect(await outcome).toBe('unattended');
    expect(await ask(FORM)).toBe('unattended');
    expect(asked()).toHaveLength(1);
  });

  it('the bridge shuts down', async () => {
    const { broker, begin, ask } = setup();
    begin('r1');
    const outcome = ask(FORM);
    broker.shutdown();
    expect(await outcome).toEqual({ action: 'cancel' });
  });
});

describe('completion of a browser step', () => {
  it('while the CLI still asks for consent counts as accept', async () => {
    const { broker, begin, ask, canceled } = setup();
    begin('r1');
    const outcome = ask(URL_STEP);
    broker.handleComplete('e1');
    expect(await outcome).toEqual({ action: 'accept' });
    expect(canceled()).toEqual(['complete']);
  });

  it('after the accept is passed on once', async () => {
    const { broker, begin, ask, reply, canceled } = setup();
    begin('r1');
    const outcome = ask(URL_STEP);
    reply({ action: 'accept' });
    await outcome;
    broker.handleComplete('e1');
    broker.handleComplete('e1');
    expect(canceled()).toEqual(['complete']);
  });

  it('is ignored for a step that is unknown, declined, or whose request is over', async () => {
    const { broker, begin, ask, reply, canceled } = setup();
    broker.handleComplete('nope');
    const { scope } = begin('r1');
    const declined = ask(URL_STEP);
    reply({ action: 'decline' });
    await declined;
    broker.handleComplete('e1');
    const accepted = ask({ ...URL_STEP, elicitationId: 'e2' });
    reply({ action: 'accept' }, 1);
    await accepted;
    scope.end();
    broker.handleComplete('e2');
    expect(canceled()).toEqual([]);
  });
});
