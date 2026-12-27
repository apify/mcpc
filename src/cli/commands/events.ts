/**
 * Events command handlers — the MCP Events extension (`io.modelcontextprotocol/events`).
 *
 * `events-poll` and `events-stream` are two ways to use a subscription, not two kinds of
 * server: both work with any event type the server delivers by polling or by a push stream,
 * and the core client hides which one it is (see core/events.ts).
 *
 * Spec: https://github.com/modelcontextprotocol/ext-events
 */

import chalk from 'chalk';
import type { CommandOptions, EventsRequest } from '../../lib/types.js';
import { ClientError, NetworkError } from '../../lib/errors.js';
import { formatDurationSecs, parseDurationSecs } from '../../lib/duration.js';
import { getSession } from '../../lib/sessions.js';
import { withMcpClient } from '../helpers.js';
import { parseCommandArgs } from '../parser.js';
import {
  formatEvent,
  formatEventExamples,
  formatEventTypeDetail,
  formatEventTypes,
  formatJson,
  formatOutput,
  formatSessionLine,
  formatWarning,
  shellQuote,
  truncateOutput,
} from '../output.js';

/** What `events-poll` and `events-stream` have in common. */
export interface EventsCommandOptions extends CommandOptions {
  args?: string[];
  cursor?: string;
  /** Raw `--max-age` value */
  maxAge?: string;
}

/**
 * Turn the command line into a request. Arguments come from the command line only, never
 * from stdin as in `tools-call`: a listener started in the background often has a stdin that
 * is open but never written to, and would wait for it forever.
 *
 * @internal exported for tests
 */
export function buildEventsRequest(name: string, options: EventsCommandOptions): EventsRequest {
  const args = parseCommandArgs(options.args);
  const request: EventsRequest = { name };
  if (Object.keys(args).length > 0) request.arguments = args;
  if (options.cursor === '') {
    throw new ClientError('--cursor is empty. Leave it out to get events from now on');
  }
  if (options.cursor !== undefined) request.cursor = options.cursor;
  if (options.maxAge !== undefined) {
    const maxAgeSecs = parseDurationSecs(options.maxAge);
    if (maxAgeSecs === null) {
      throw new ClientError(
        `Invalid --max-age value: "${options.maxAge}". Must be a number of seconds, or a duration like 30s, 5m or 1h.`
      );
    }
    if (options.cursor === undefined) {
      throw new ClientError(
        '--max-age needs --cursor: it skips old events after the cursor. ' +
          'Without a cursor there are none, as only events from now on are returned'
      );
    }
    request.maxAgeMs = Math.round(maxAgeSecs * 1000);
  }
  return request;
}

/** The command that continues after `cursor`, for hints. */
function resumeCommand(
  target: string,
  command: string,
  name: string,
  options: EventsCommandOptions,
  cursor: string
): string {
  // The server chooses the cursor, so it may hold characters that upset a terminal
  const isPrintable = !/\p{Cc}/u.test(cursor);
  const words = [name, ...(options.args ?? []), '--cursor'].map(shellQuote);
  words.push(isPrintable ? shellQuote(cursor) : '<cursor>');
  return `mcpc ${target} ${command} ${words.join(' ')}`;
}

/** List the event types the server publishes. */
export async function listEvents(
  target: string,
  options: CommandOptions & { full?: boolean }
): Promise<void> {
  await withMcpClient(target, options, async (client) => {
    const events = await client.listEvents();
    if (options.outputMode === 'json') {
      console.log(formatOutput(events, 'json'));
      return;
    }
    const output = formatEventTypes(events, { full: options.full === true, sessionName: target });
    console.log(`${options.maxChars ? truncateOutput(output, options.maxChars) : output}\n`);
  });
}

/** Show one event type: its arguments and payload. */
export async function getEvent(
  target: string,
  name: string,
  options: CommandOptions
): Promise<void> {
  await withMcpClient(target, options, async (client) => {
    const event = (await client.listEvents()).find((candidate) => candidate.name === name);
    if (!event) {
      throw new ClientError(
        `Event type not found: ${name}. To see the available ones, run: mcpc ${target} events-list`
      );
    }
    if (options.outputMode === 'json') {
      console.log(formatOutput(event, 'json'));
      return;
    }
    const isReceivable = event.delivery.some((mode) => mode !== 'webhook');
    console.log(formatEventTypeDetail(event));
    console.log(
      isReceivable
        ? `\n${formatEventExamples(event, target)}\n`
        : chalk.dim('\nThe server delivers it only by webhook, which mcpc does not support yet.\n')
    );
  });
}

/** Print the events that arrived since a cursor, and the cursor to continue from. */
export async function pollEvents(
  target: string,
  name: string,
  options: EventsCommandOptions & { wait?: boolean }
): Promise<void> {
  const request = buildEventsRequest(name, options);
  await withMcpClient(target, options, async (client) => {
    const result = await client.pollEvents({ ...request, ...(options.wait && { wait: true }) });
    if (options.outputMode === 'json') {
      console.log(formatJson(result));
      return;
    }

    const { events, cursor, truncated } = result;
    if (truncated) {
      console.log(formatWarning('Some events after the cursor are no longer on the server.'));
    }
    if (events.length > 0) {
      const output = [chalk.bold(`Events (${events.length}):`), ...events.map(formatEvent)].join(
        '\n'
      );
      console.log(options.maxChars ? truncateOutput(output, options.maxChars) : output);
    } else {
      console.log('No new events.');
    }
    console.log(chalk.dim(`\n${pollHint(target, name, options, events.length > 0, cursor)}`));
  });
}

function pollHint(
  target: string,
  name: string,
  options: EventsCommandOptions,
  hasEvents: boolean,
  cursor: string | null
): string {
  if (cursor !== null) {
    const command = resumeCommand(target, 'events-poll', name, options, cursor);
    return `To get ${hasEvents ? 'newer events' : 'events from this point on'}, run: ${command}`;
  }
  const words = [name, ...(options.args ?? [])].map(shellQuote).join(' ');
  return (
    'The server keeps no past events of this type, so events between two polls are lost. ' +
    `To get them all, run: mcpc ${target} events-stream ${words}`
  );
}

/**
 * Print events as they arrive until Ctrl+C or `--timeout`, both of which are a normal end.
 * Only events go to stdout, one per line; everything else goes to stderr.
 */
export async function streamEvents(
  target: string,
  name: string,
  options: EventsCommandOptions
): Promise<void> {
  const request = buildEventsRequest(name, options);
  const isHuman = options.outputMode === 'human';
  const { timeoutSecs } = options;

  await withMcpClient(target, { ...options, hideTarget: true }, async (client, context) => {
    const session = isHuman && context.sessionName ? await getSession(target) : undefined;
    if (session) console.error(`[${formatSessionLine(session)}]\n`);

    const controller = new AbortController();
    let isActive = false;
    let lastCursor: string | null = null;

    const printResumeHint = (): void => {
      if (!isHuman || lastCursor === null) return;
      const command = resumeCommand(target, 'events-stream', name, options, lastCursor);
      console.error(chalk.dim(`\nTo continue after the last event, run: ${command}`));
    };
    const stop = (): void => {
      if (controller.signal.aborted) return;
      controller.abort();
      // Printed right here: the process-wide signal handler exits without waiting for more
      printResumeHint();
    };
    let isTimedOut = false;
    const stopOnTimeout = (): void => {
      isTimedOut = true;
      stop();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // The reader is gone (`events-stream ... | head -1`), so nobody misses the rest
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') process.exit(0);
      throw error;
    });
    const timer =
      timeoutSecs === undefined ? undefined : setTimeout(stopOnTimeout, timeoutSecs * 1000);

    try {
      await client.streamEvents(
        request,
        (update) => {
          switch (update.type) {
            case 'active':
              isActive = true;
              if (isHuman) {
                const limit =
                  timeoutSecs === undefined
                    ? ''
                    : `, stops after ${formatDurationSecs(timeoutSecs)}`;
                console.error(chalk.dim(`Listening for ${name}${limit} (Ctrl+C to stop)`));
              }
              break;
            case 'event':
              lastCursor = update.event.cursor ?? null;
              process.stdout.write(
                `${isHuman ? formatEvent(update.event) : JSON.stringify(update.event)}\n`
              );
              break;
            case 'gap':
              console.error(formatWarning('Some events may have been lost at this point.'));
              break;
          }
        },
        controller.signal
      );
    } catch (error) {
      printResumeHint();
      throw error;
    } finally {
      clearTimeout(timer);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }

    if (isTimedOut && !isActive) {
      throw new NetworkError(
        `The server did not answer the request for ${name} events within ${formatDurationSecs(timeoutSecs ?? 0)}. ` +
          `For details, run: mcpc ${target} logs`
      );
    }
  });
}
