/**
 * Unit tests for elicitation over IPC: BridgeClient against a fake bridge on a real socket.
 */

import net from 'net';
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { BridgeClient, type ElicitHandler } from '../../../src/lib/bridge-client.js';
import { IpcTimeoutError, NetworkError } from '../../../src/lib/errors.js';
import type {
  ElicitCancelReason,
  ElicitRequestPayload,
  IpcMessage,
} from '../../../src/lib/types.js';

const sleep = (millis: number): Promise<void> => new Promise((r) => setTimeout(r, millis));
const form = (elicitId: string): ElicitRequestPayload => ({
  elicitId,
  mode: 'form',
  message: 'm',
  requestedSchema: { type: 'object', properties: {} },
});

// Unix domain sockets only; Windows uses named pipes with different semantics.
describe.skipIf(process.platform === 'win32')('BridgeClient elicitation', () => {
  let server: net.Server;
  let connection: net.Socket;
  let client: BridgeClient;
  let received: IpcMessage[];
  let socketPath: string;

  const send = (message: IpcMessage): void => void connection.write(JSON.stringify(message) + '\n');
  const until = async <T>(get: () => T | undefined): Promise<T> =>
    await vi.waitFor(() => {
      const value = get();
      if (value === undefined) throw new Error('not yet');
      return value;
    });
  const nextRequest = (): Promise<IpcMessage> =>
    until(() => received.find((m) => m.type === 'request'));
  const answers = (): unknown[] =>
    received.filter((m) => m.type === 'elicit-response').map((m) => m.elicitResponse);

  beforeEach(async () => {
    received = [];
    socketPath = join(tmpdir(), `mcpc-bce-${Math.random().toString(36).slice(2)}.sock`);
    const connected = new Promise<void>((resolve) => {
      server = net.createServer((socket) => {
        connection = socket;
        let buffer = '';
        socket.on('error', () => {});
        socket.on('data', (data) => {
          buffer += data.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          received.push(...lines.map((line) => JSON.parse(line) as IpcMessage));
        });
        resolve();
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    client = new BridgeClient(socketPath);
    await client.connect();
    await connected;
  });

  afterEach(async () => {
    await client.close().catch(() => {});
    server.close();
    rmSync(socketPath, { force: true });
  });

  it('says on each request whether it can be asked', async () => {
    void client.request('callTool').catch(() => {});
    expect(await nextRequest()).not.toHaveProperty('elicit');
    received.length = 0;
    client.setElicitHandler(async () => ({ action: 'decline' }), { interactive: false });
    void client.request('callTool').catch(() => {});
    expect((await nextRequest()).elicit).toEqual({ supported: true, interactive: false });
    received.length = 0;
    void client.stream('streamEvents', {}, () => {}).catch(() => {});
    expect((await nextRequest()).elicit).toEqual({ supported: true, interactive: false });
  });

  it('sends the answer of the handler, and the request goes on', async () => {
    client.setElicitHandler(async () => ({ action: 'accept', content: { a: 1 } }), {
      interactive: true,
    });
    const result = client.request('callTool');
    const { id } = await nextRequest();
    send({ type: 'elicit-request', id: id!, elicitRequest: form('e1') });
    await until(() => answers()[0]);
    expect(answers()).toEqual([{ elicitId: 'e1', action: 'accept', content: { a: 1 } }]);
    send({ type: 'response', id: id!, result: 'done' });
    expect(await result).toBe('done');
  });

  it('declines without a handler, and when the handler fails', async () => {
    send({ type: 'elicit-request', id: 'r', elicitRequest: form('e1') });
    await until(() => answers()[0]);
    client.setElicitHandler(() => Promise.reject(new Error('broken')), { interactive: true });
    send({ type: 'elicit-request', id: 'r', elicitRequest: form('e2') });
    await until(() => answers()[1]);
    expect(answers()).toEqual([
      { elicitId: 'e1', action: 'decline' },
      { elicitId: 'e2', action: 'decline' },
    ]);
  });

  it('asks one question at a time, and skips one that was called off meanwhile', async () => {
    const log: string[] = [];
    const handler: ElicitHandler = async ({ elicitId }) => {
      log.push(`start ${elicitId}`);
      await sleep(40);
      log.push(`end ${elicitId}`);
      return { action: 'decline' };
    };
    client.setElicitHandler(handler, { interactive: true });
    for (const id of ['e1', 'e2', 'e3']) {
      send({ type: 'elicit-request', id: 'r', elicitRequest: form(id) });
    }
    send({ type: 'elicit-cancel', id: 'r', elicitCancel: { elicitId: 'e2', reason: 'complete' } });
    await until(() => answers()[1]);
    expect(log).toEqual(['start e1', 'end e1', 'start e3', 'end e3']);
  });

  it('tells the handler when its question is called off', async () => {
    const reasons: ElicitCancelReason[] = [];
    client.setElicitHandler(
      (_request, { onCancel }) =>
        new Promise((resolve) => {
          onCancel((reason) => {
            reasons.push(reason);
            resolve({ action: 'cancel' });
          });
        }),
      { interactive: true }
    );
    send({ type: 'elicit-request', id: 'r', elicitRequest: form('e1') });
    await sleep(20);
    send({
      type: 'elicit-cancel',
      id: 'r',
      elicitCancel: { elicitId: 'e1', reason: 'server-cancel' },
    });
    await until(() => reasons[0]);
    expect(reasons).toEqual(['server-cancel']);
  });

  it('reports the completion of a browser step after it was accepted', async () => {
    const reasons: ElicitCancelReason[] = [];
    client.setElicitHandler(
      async (_request, { onCancel }) => {
        onCancel((reason) => reasons.push(reason));
        return { action: 'accept' };
      },
      { interactive: true }
    );
    const url: ElicitRequestPayload = {
      elicitId: 'e1',
      mode: 'url',
      message: 'm',
      url: 'https://a.example/',
    };
    send({ type: 'elicit-request', id: 'r', elicitRequest: url });
    await until(() => answers()[0]);
    send({ type: 'elicit-cancel', id: 'r', elicitCancel: { elicitId: 'e1', reason: 'complete' } });
    await until(() => reasons[0]);
    expect(reasons).toEqual(['complete']);
  });

  it('closes an open prompt when the bridge goes away', async () => {
    const reasons: ElicitCancelReason[] = [];
    client.setElicitHandler(
      (_request, { onCancel }) =>
        new Promise(() => {
          onCancel((reason) => reasons.push(reason));
        }),
      { interactive: true }
    );
    const result = client.request('callTool');
    const { id } = await nextRequest();
    send({ type: 'elicit-request', id: id!, elicitRequest: form('e1') });
    await sleep(20);
    connection.destroy();
    await expect(result).rejects.toThrow(NetworkError);
    expect(reasons).toEqual(['request-ended']);
  });
});

describe.skipIf(process.platform === 'win32')('BridgeClient timeout during a prompt', () => {
  it('stops while the user is asked, and starts afresh afterwards', async () => {
    // No real socket: it would not keep up with the fake time
    vi.useFakeTimers();
    try {
      const client = new BridgeClient('/unused');
      const internals = client as unknown as {
        socket: unknown;
        handleMessage: (message: IpcMessage) => void;
      };
      const sent: IpcMessage[] = [];
      internals.socket = {
        write: (data: string) => void sent.push(JSON.parse(data) as IpcMessage),
      };

      let answer!: () => void;
      client.setElicitHandler(
        () => new Promise((resolve) => (answer = () => resolve({ action: 'decline' }))),
        { interactive: true }
      );
      let failure: unknown;
      const timeoutSecs = 10;
      client.request('callTool', {}, timeoutSecs).catch((error: unknown) => (failure = error));
      internals.handleMessage({
        type: 'elicit-request',
        id: sent[0]!.id!,
        elicitRequest: form('e1'),
      });

      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(failure).toBeUndefined();

      answer();
      await vi.advanceTimersByTimeAsync(timeoutSecs * 1000);
      expect(sent[1]?.type).toBe('elicit-response');
      expect(failure).toBeUndefined();
      // The margin added to --timeout is 10 s
      await vi.advanceTimersByTimeAsync(10_001);
      expect(failure).toBeInstanceOf(IpcTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });
});
