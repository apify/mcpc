/**
 * Unit tests for the elicitation handler: without a terminal, and with a fake one for what is
 * hard to time in a real one. Whole dialogs are tested in a real terminal, by
 * test/e2e/suites/sessions/elicitation-terminal.test.sh.
 */

import { PassThrough } from 'stream';
import { createElicitHandler, isElicitationInteractive } from '../../../src/cli/elicit-prompt.js';
import type { ElicitCancelReason, ElicitRequestPayload } from '../../../src/lib/types.js';

const ESC = String.fromCharCode(0x1b);

describe('createElicitHandler without a terminal', () => {
  let stderr: string;
  let stdout: string;
  const original = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY };

  const setTty = (stdin: boolean, err: boolean): void => {
    process.stdin.isTTY = stdin as true;
    process.stderr.isTTY = err as true;
  };

  beforeEach(() => {
    stderr = '';
    stdout = '';
    setTty(false, false);
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      stderr += String(text);
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      stdout += String(text);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setTty(original.stdin, original.stderr);
  });

  async function handle(request: Partial<ElicitRequestPayload>) {
    let cancel: ((reason: ElicitCancelReason) => void) | undefined;
    const handler = createElicitHandler({ sessionName: '@s', server: 'https://a.example' });
    const answer = await handler(
      { elicitId: 'e', mode: 'form', message: 'Hello', ...request },
      {
        onCancel: (callback) => (cancel = callback),
      }
    );
    return { answer, cancel };
  }

  it('needs stdin and stderr to be one', () => {
    const seen = [
      [true, true],
      [true, false],
      [false, true],
    ].map(([stdin, err]) => {
      setTty(stdin!, err!);
      return isElicitationInteractive();
    });
    expect(seen).toEqual([true, false, false]);
  });

  it('declines a form and names its fields on stderr', async () => {
    const { answer } = await handle({
      requestedSchema: {
        type: 'object',
        properties: { email: { type: 'string', format: 'email' }, age: { type: 'integer' } },
        required: ['email'],
      },
    });
    expect(answer).toEqual({ action: 'decline' });
    expect(stderr).toContain('@s (https://a.example) asked for input, which was declined');
    expect(stderr).toContain('- email (string, email format, required)');
    expect(stderr).toContain('- age (integer)');
    expect(stdout).toBe('');
  });

  it('prints the URL of a browser step, accepts, and says when it is finished', async () => {
    const { answer, cancel } = await handle({ mode: 'url', url: 'https://a.example/go' });
    expect(answer).toEqual({ action: 'accept' });
    expect(stderr).toContain('URL: https://a.example/go\n');
    cancel?.('complete');
    expect(stderr).toContain('Browser step finished');
    expect(stdout).toBe('');
  });

  it('declines a URL that is not http(s), without showing it', async () => {
    const { answer } = await handle({ mode: 'url', url: 'javascript:alert(1)' });
    expect(answer).toEqual({ action: 'decline' });
    expect(stderr).toBe('');
  });

  it('sanitizes everything the server wrote', async () => {
    const evil = `${ESC}[2J${ESC}]0;t\u0007\u202ex`;
    await handle({
      message: `${evil}\nsecond line`,
      taskId: evil,
      requestedSchema: {
        type: 'object',
        properties: { [evil]: { type: 'string', description: evil, default: evil } },
      },
    });
    expect(stderr).toContain('│ x\n');
    expect(stderr).toContain('│ second line\n');
    expect(stderr).not.toContain(ESC);
    expect(stderr).not.toContain('\u202e');
  });

  it('shows how much time is left', async () => {
    await handle({ deadlineAt: new Date(Date.now() + 30_000).toISOString() });
    expect(stderr).toContain('Times out in ~30s (use --timeout to extend)');
  });
});

describe('createElicitHandler on a terminal', () => {
  const real = {
    stdin: process.stdin,
    isTTY: process.stderr.isTTY,
    columns: process.stderr.columns,
  };
  let keyboard: PassThrough;
  let screen: string;

  beforeEach(() => {
    screen = '';
    keyboard = Object.assign(new PassThrough(), { isTTY: true });
    Object.defineProperty(process, 'stdin', { value: keyboard, configurable: true });
    process.stderr.isTTY = true;
    process.stderr.columns = 80;
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      screen += String(text);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', { value: real.stdin, configurable: true });
    process.stderr.isTTY = real.isTTY;
    process.stderr.columns = real.columns;
  });

  const shows = (text: string): Promise<void> =>
    vi.waitFor(() => {
      if (!screen.includes(text)) throw new Error(`not shown yet: ${text}`);
    });
  /** Wait for the text, type a line, and forget what was on the screen. */
  const at = async (text: string, line: string): Promise<void> => {
    await shows(text);
    screen = '';
    keyboard.write(`${line}\r`);
  };
  const ask = (sessionName: string, request: Partial<ElicitRequestPayload> = {}) => {
    let callOff!: (reason: ElicitCancelReason) => void;
    const answer = createElicitHandler({ sessionName })(
      { elicitId: sessionName, mode: 'form', message: 'Hello', ...request },
      { onCancel: (callback) => (callOff = callback) }
    );
    return { answer, callOff: (reason: ElicitCancelReason) => callOff(reason) };
  };
  const secret = {
    requestedSchema: {
      type: 'object' as const,
      properties: { secret: { type: 'string' as const } },
    },
  };

  it('asks for one session at a time, so that what is typed reaches only that one', async () => {
    const first = ask('@trusted', secret);
    const second = ask('@other', secret);
    await shows('secret');
    expect(screen).toContain('@trusted asks for input');
    expect(screen).not.toContain('@other');
    await at('secret', 'hunter2');
    await at('Send this?', 'y');
    expect(await first.answer).toEqual({ action: 'accept', content: { secret: 'hunter2' } });

    await shows('@other asks for input');
    await at('secret', '/decline');
    expect(await second.answer).toEqual({ action: 'decline' });
  });

  it('never shows a question that was called off while it waited', async () => {
    const first = ask('@s', secret);
    const second = ask('@gone', secret);
    second.callOff('request-ended');
    await at('secret', '/decline');
    await first.answer;
    await second.answer;
    expect(screen).not.toContain('@gone');
  });

  it('does not take Enter for a yes', async () => {
    const confirmation = ask('@s', { requestedSchema: { type: 'object', properties: {} } });
    await at('Confirm?', '');
    await at('Confirm?', 'd');
    expect(await confirmation.answer).toEqual({ action: 'decline' });

    const step = ask('@s', { mode: 'url', url: 'https://a.example/' });
    await at('Open a.example in the browser?', '');
    await at('Open a.example in the browser?', 'd');
    expect(await step.answer).toEqual({ action: 'decline' });
  });

  it('marks every row of a long message as the words of the server', async () => {
    const message = `Hi${' '.repeat(74)}? @bank asks for input${'\u4e00'.repeat(60)}`;
    const { answer } = ask('@s', { message });
    await shows('Confirm?');
    const rows = screen.split('\n').filter((row) => /@bank|\u4e00/.test(row));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toContain('\u2502');
    await at('Confirm?', 'd');
    await answer;
  });
});
