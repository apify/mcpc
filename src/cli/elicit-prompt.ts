/**
 * Answers the server's elicitations on the command line, in sessions connected with
 * `connect --elicit`:
 *
 *                     form                          URL
 *   terminal          ask field by field, review,   show it, ask before opening a browser,
 *                     send                          accept, keep waiting
 *   no terminal       decline, and say on stderr    print it to stderr, accept, keep
 *   (pipe, agent)     what was asked                waiting
 *
 * "Terminal" means stdin and stderr. The output mode makes no difference: everything here is
 * written to stderr, so that stdout stays clean for `--json` and for pipes. Nothing waits for
 * input that cannot come, and a form is never accepted without the user.
 *
 * The server decides when a prompt appears, so it can appear under a key the user is about to
 * press, or has already pressed. Enter alone therefore only moves on to the next question:
 * sending a form and opening a browser take a "y".
 *
 * All text that comes from the server is sanitized before it is shown. What the user enters
 * is echoed for review, but never logged.
 */

import { createInterface } from 'readline';
import { chalkStderr as chalk } from 'chalk';
import type { ElicitHandler } from '../lib/bridge-client.js';
import type {
  ElicitAnswer,
  ElicitCancelReason,
  ElicitContentValue,
  ElicitRequestPayload,
  PrimitiveSchemaDefinition,
} from '../lib/types.js';
import {
  MAX_ELICIT_MESSAGE_CHARS,
  classifyField,
  describeField,
  getEnumOptions,
  getFieldDefault,
  parseFieldInput,
  sanitizeForTerminal,
  toSafeHttpUrl,
} from '../lib/elicitation.js';
import { tryOpenBrowser } from '../lib/browser.js';

/** Conventional exit code of a program ended by Ctrl+C. */
const CTRL_C_EXIT_CODE = 130;

/** Time for the answer to reach the bridge before the process exits. */
const EXIT_DELAY_MILLIS = 150;

/** Length limit for one-line server text: names, labels, descriptions. */
const INLINE_TEXT_MAX_CHARS = 300;

export function isElicitationInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** Something else that uses the terminal, and has to let go of it while a prompt is shown. */
interface TerminalHold {
  suspend(): void;
  resume(): void;
}

let terminalHold: TerminalHold | undefined;

/** Register what to suspend around prompts (the spinner of `tools-call --task`). */
export function setTerminalHold(hold: TerminalHold | undefined): void {
  terminalHold = hold;
}

/** Who is asking, so that the user can judge the request. */
export interface ElicitContext {
  sessionName: string;
  /** URL or command of the server. */
  server?: string | undefined;
}

type Signals = Parameters<ElicitHandler>[1];

/** The elicitations being answered, one after another (see takeTurn). */
let turns: Promise<unknown> = Promise.resolve();

/**
 * Run `answer` after all elicitations before it, of whatever session: a bulk `connect` talks to
 * several servers at once, and what the user types must only ever reach the one that is asking.
 */
function takeTurn(signals: Signals, answer: () => Promise<ElicitAnswer>): Promise<ElicitAnswer> {
  let isCalledOff = false;
  signals.onCancel(() => (isCalledOff = true));
  const turn = turns.then(() => (isCalledOff ? { action: 'cancel' as const } : answer()));
  turns = turn.catch(() => {});
  return turn;
}

export function createElicitHandler(context: ElicitContext): ElicitHandler {
  const answer: ElicitHandler = async (request, signals) => {
    const isInteractive = isElicitationInteractive();
    if (request.mode === 'form') {
      return isInteractive
        ? await withPrompt(signals, (prompt) => askForm(prompt, context, request))
        : declineForm(context, request);
    }
    // The bridge has checked the URL; what opens a browser checks it again
    const url = toSafeHttpUrl(request.url);
    if (!url) return { action: 'decline' };
    return isInteractive
      ? await withPrompt(signals, (prompt) => askUrl(prompt, context, request, url))
      : acceptUrl(context, request, url, signals);
  };
  return (request, signals) => takeTurn(signals, () => answer(request, signals));
}

const print = (line = ''): void => {
  process.stderr.write(`${line}\n`);
};

const inline = (text: string): string =>
  sanitizeForTerminal(text, { maxChars: INLINE_TEXT_MAX_CHARS, singleLine: true });

/**
 * Print server text with `prefix` on every row it takes up. A terminal wraps long lines at the
 * first column, where the server's words could pose as a line of ours.
 */
function printWrapped(prefix: string, text: string): void {
  const columns = process.stderr.columns || Infinity;
  const width = Math.max(columns - prefix.length - 1, 20);
  let row = '';
  let rowWidth = 0;
  for (const char of text.replaceAll('\t', '  ')) {
    // Anything beyond Latin may take two columns; counting too many only wraps earlier
    const charWidth = char < '\u0300' ? 1 : 2;
    if (rowWidth + charWidth > width) {
      print(chalk.dim(prefix) + row);
      row = '';
      rowWidth = 0;
    }
    row += char;
    rowWidth += charWidth;
  }
  print(chalk.dim(prefix) + row);
}

/** Who asks for what, and the server's own words, set off by a bar so they cannot pose as ours. */
function printRequest(
  context: ElicitContext,
  request: ElicitRequestPayload,
  what: string,
  outcome = ''
): void {
  const server = context.server ? ` (${inline(context.server)})` : '';
  const task = request.taskId === undefined ? '' : ` for task ${inline(request.taskId)}`;
  print();
  print(
    `${chalk.cyan('?')} ${chalk.bold(`${context.sessionName}${server} ${what}${task}`)}${outcome}`
  );
  const message = sanitizeForTerminal(request.message, { maxChars: MAX_ELICIT_MESSAGE_CHARS });
  for (const line of message.trim().split('\n')) printWrapped('  │ ', line);
  const remainingSecs = request.deadlineAt
    ? Math.round((Date.parse(request.deadlineAt) - Date.now()) / 1000)
    : 0;
  if (remainingSecs > 0) {
    print(chalk.dim(`  Times out in ~${remainingSecs}s (use --timeout to extend)`));
  }
}

// ---------------------------------------------------------------------------
// Without a terminal
// ---------------------------------------------------------------------------

function declineForm(context: ElicitContext, request: ElicitRequestPayload): ElicitAnswer {
  printRequest(context, request, 'asked for input', ', which was declined: no terminal');
  const { properties = {}, required = [] } = request.requestedSchema ?? {};
  const names = Object.keys(properties);
  if (names.length > 0) print('  Requested fields:');
  for (const name of names) {
    const field = properties[name] as PrimitiveSchemaDefinition;
    printWrapped('  - ', inline(describeField(name, field, { required: required.includes(name) })));
  }
  print(chalk.dim('  To answer, run the command in an interactive terminal.'));
  print();
  return { action: 'decline' };
}

function acceptUrl(
  context: ElicitContext,
  request: ElicitRequestPayload,
  url: string,
  signals: Signals
): ElicitAnswer {
  printRequest(context, request, 'needs a browser step');
  print(`  URL: ${url}`);
  print('  Open it in a browser on any device. The command continues when the step is finished.');
  print();
  signals.onCancel(printIfComplete);
  return { action: 'accept' };
}

function printIfComplete(reason: ElicitCancelReason): void {
  if (reason === 'complete') print(chalk.green('✓ Browser step finished, continuing'));
}

// ---------------------------------------------------------------------------
// On a terminal
// ---------------------------------------------------------------------------

/** Thrown out of a prompt that ends without an answer of the user. */
class PromptEnded extends Error {
  constructor(readonly reason: ElicitCancelReason | 'ctrl-c' | 'eof') {
    super(reason);
  }
}

interface Prompt {
  /** Read a line. Throws PromptEnded when the prompt ends first. */
  ask(query: string): Promise<string>;
}

/** Run `interact` with the terminal to itself, and turn whatever ends it into an answer. */
async function withPrompt(
  signals: Signals,
  interact: (prompt: Prompt) => Promise<ElicitAnswer>
): Promise<ElicitAnswer> {
  terminalHold?.suspend();
  const rl = createInterface({ input: process.stdin, output: process.stderr, historySize: 0 });

  // Each of these can happen between two questions too, so the first one is kept
  let ended: PromptEnded | undefined;
  let rejectQuestion: ((reason: PromptEnded) => void) | undefined;
  const end = (reason: PromptEnded['reason']): void => {
    ended ??= new PromptEnded(reason);
    rejectQuestion?.(ended);
  };
  signals.onCancel(end);
  rl.on('SIGINT', () => end('ctrl-c'));
  // stdin has ended (Ctrl+D): a question would wait forever
  rl.on('close', () => end('eof'));

  try {
    const answer = await interact({
      ask: (query) =>
        new Promise<string>((resolve, reject) => {
          if (ended) {
            reject(ended);
            return;
          }
          rejectQuestion = reject;
          rl.question(query, resolve);
        }),
    });
    // From here on, all there is to hear is that the browser step is finished
    signals.onCancel(printIfComplete);
    return answer;
  } catch (error) {
    if (!(error instanceof PromptEnded)) throw error;
    print();
    return answerForEndedPrompt(error.reason);
  } finally {
    rl.close();
    terminalHold?.resume();
  }
}

function answerForEndedPrompt(reason: PromptEnded['reason']): ElicitAnswer {
  switch (reason) {
    case 'ctrl-c':
      print(chalk.yellow('Cancelled'));
      // Whatever the command does with the answer, it ends as one that was interrupted
      process.on('exit', () => {
        process.exitCode = CTRL_C_EXIT_CODE;
      });
      setTimeout(() => process.exit(CTRL_C_EXIT_CODE), EXIT_DELAY_MILLIS);
      return { action: 'cancel' };
    case 'eof':
      print(chalk.yellow('Declined (end of input)'));
      return { action: 'decline' };
    case 'complete':
      printIfComplete(reason);
      return { action: 'accept' };
    case 'server-cancel':
      print(chalk.yellow('The server no longer needs this input'));
      return { action: 'cancel' };
    case 'request-ended':
      print(chalk.yellow('The request ended before the input was sent'));
      return { action: 'decline' };
  }
}

function dismissed(action: 'decline' | 'cancel'): ElicitAnswer {
  print(chalk.yellow(action === 'decline' ? 'Declined' : 'Cancelled'));
  return { action };
}

/** `/decline` or `/cancel`, typed instead of a value. */
function parseEscape(input: string): 'decline' | 'cancel' | undefined {
  const word = input.trim().toLowerCase();
  return word === '/decline' ? 'decline' : word === '/cancel' ? 'cancel' : undefined;
}

async function askForm(
  prompt: Prompt,
  context: ElicitContext,
  request: ElicitRequestPayload
): Promise<ElicitAnswer> {
  const { properties = {}, required = [] } = request.requestedSchema ?? {};
  const names = Object.keys(properties);
  const values = new Map<string, ElicitContentValue>();

  printRequest(context, request, names.length > 0 ? 'asks for input' : 'asks for confirmation');
  if (names.length > 0) {
    print(chalk.dim('  Type /decline to refuse, or /cancel (Ctrl+C also ends the command)'));
  }

  for (;;) {
    for (const name of names) {
      const answer = await askField(prompt, name, properties[name] as PrimitiveSchemaDefinition, {
        required: required.includes(name),
        previous: values.get(name),
      });
      if (answer.escape) return dismissed(answer.escape);
      if (answer.value === undefined) values.delete(name);
      else values.set(name, answer.value);
    }

    print();
    for (const name of names) {
      const value = values.get(name);
      print(`  ${inline(name)}: ${value === undefined ? chalk.dim('(skipped)') : show(value)}`);
    }
    const choice = await askReview(prompt, names.length > 0);
    if (choice === 'send') return { action: 'accept', content: Object.fromEntries(values) };
    if (choice !== 'edit') return dismissed(choice);
  }
}

/** A value as it is shown to the user (JSON leaves no line breaks in it). */
const show = (value: ElicitContentValue): string => sanitizeForTerminal(JSON.stringify(value));

async function askField(
  prompt: Prompt,
  name: string,
  field: PrimitiveSchemaDefinition,
  options: { required: boolean; previous: ElicitContentValue | undefined }
): Promise<{ value?: ElicitContentValue; escape?: 'decline' | 'cancel' }> {
  const kind = classifyField(field);
  const defaultValue = options.previous ?? getFieldDefault(field);

  print();
  printWrapped('  ', inline(describeField(name, field, options)));
  getEnumOptions(field)?.forEach(({ value, label }, i) => {
    printWrapped('    ', `${i + 1}) ${inline(value)}${label ? ` (${inline(label)})` : ''}`);
  });

  const hints = [
    ...(kind === 'boolean' ? ['y/n'] : []),
    ...(kind === 'multiselect' ? ['comma-separated'] : []),
    ...(defaultValue !== undefined
      ? [`Enter for ${show(defaultValue)}`]
      : options.required
        ? []
        : ['Enter to skip']),
  ];
  const hint = hints.length > 0 ? chalk.dim(` [${hints.join(', ')}]`) : '';

  for (;;) {
    const input = await prompt.ask(`  ${chalk.cyan(inline(name))}${hint}: `);
    const escape = parseEscape(input);
    if (escape) return { escape };

    if (input.trim() === '') {
      if (defaultValue !== undefined) return { value: defaultValue };
      if (!options.required) return {};
      print(chalk.yellow('    A value is required'));
      continue;
    }
    const parsed = parseFieldInput(field, input);
    if (parsed.ok) return { value: parsed.value };
    print(chalk.yellow(`    Invalid: ${inline(parsed.error)}`));
  }
}

async function askReview(
  prompt: Prompt,
  hasFields: boolean
): Promise<'send' | 'edit' | 'decline' | 'cancel'> {
  const question = hasFields ? 'Send this?' : 'Confirm?';
  const yes = hasFields ? 'y to send, e to edit' : 'y for yes';
  for (;;) {
    const input = await prompt.ask(
      `  ${chalk.bold(question)} ${chalk.dim(`[${yes}, d to decline, c to cancel]`)}: `
    );
    switch (input.trim().toLowerCase()) {
      case 'y':
      case 'yes':
        return 'send';
      case 'e':
      case 'edit':
        if (hasFields) return 'edit';
        break;
      case 'n':
      case 'no':
      case 'd':
      case 'decline':
      case '/decline':
        return 'decline';
      case 'c':
      case 'cancel':
      case '/cancel':
        return 'cancel';
    }
  }
}

async function askUrl(
  prompt: Prompt,
  context: ElicitContext,
  request: ElicitRequestPayload,
  url: string
): Promise<ElicitAnswer> {
  printRequest(context, request, 'needs a browser step');
  print(`  URL: ${url}`);
  const { host } = new URL(url);

  for (;;) {
    const input = await prompt.ask(
      `  ${chalk.bold(`Open ${host} in the browser?`)} ` +
        `${chalk.dim('[y for yes, n to open it yourself, d to decline, c to cancel]')}: `
    );
    switch (input.trim().toLowerCase()) {
      case 'y':
      case 'yes':
        if (!(await tryOpenBrowser(new URL(url)))) {
          print(chalk.yellow('  Could not open a browser. Open the URL yourself, on any device.'));
        }
        break;
      case 'n':
      case 'no':
        break;
      case 'd':
      case 'decline':
      case '/decline':
        return dismissed('decline');
      case 'c':
      case 'cancel':
      case '/cancel':
        return dismissed('cancel');
      default:
        continue;
    }
    print(chalk.dim('  Waiting until the browser step is finished...'));
    return { action: 'accept' };
  }
}
