/**
 * Unit tests for the elicitation handler without a terminal. The prompts are tested in a real
 * one, by test/e2e/suites/sessions/elicitation-terminal.test.sh.
 */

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
