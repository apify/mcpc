/**
 * `request` command: send any JSON-RPC request and print the server's raw result
 */

import chalk from 'chalk';
import type { CommandOptions } from '../../lib/types.js';
import { ClientError } from '../../lib/errors.js';
import { refusedRequestReason } from '../../core/raw-request.js';
import { formatJson, truncateOutput } from '../output.js';
import { withMcpClient } from '../helpers.js';
import { KNOWN_SESSION_COMMANDS, normalizeSlashCommand, readCommandArgs } from '../parser.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reject a whole JSON-RPC message passed where the method or its params belong. mcpc writes
 * the envelope itself (the bridge owns the message IDs), so the error says how to split it.
 */
function envelopeError(target: string, method?: unknown): ClientError {
  const name = typeof method === 'string' ? method : '<method>';
  return new ClientError(
    `Expected a method and its params, not a whole JSON-RPC message (mcpc adds the envelope). Use:\n` +
      `  mcpc ${target} request ${name} '<params as JSON>'`
  );
}

/** Next step for a result printed in human mode, or undefined when there is nothing useful. */
export function requestHint(target: string, method: string, result: unknown): string | undefined {
  const hasNextPage = isRecord(result) && typeof result.nextCursor === 'string';
  const command = normalizeSlashCommand(method);
  if (method.includes('/') && KNOWN_SESSION_COMMANDS.includes(command)) {
    return hasNextPage
      ? `This is one page. For all of them, formatted, run: mcpc ${target} ${command}`
      : `For formatted output, run: mcpc ${target} ${command}`;
  }
  return hasNextPage
    ? `This is one page. For the next one, add its nextCursor value to the params as cursor:=<value>`
    : undefined;
}

/**
 * Send `method` with the given params. Params take the same forms as tool arguments:
 * positional key:=value pairs, one inline JSON object, or JSON on stdin.
 */
export async function sendRequest(
  target: string,
  method: string,
  options: CommandOptions & { args?: string[] }
): Promise<void> {
  if (method.trimStart().startsWith('{')) {
    let message: unknown;
    try {
      message = JSON.parse(method);
    } catch {
      // Not JSON after all; the generic form of the hint still applies
    }
    throw envelopeError(target, isRecord(message) ? message.method : undefined);
  }

  // Checked before anything is read or sent, so the reason can name this session. The core
  // client repeats the check in the bridge.
  const refusal = refusedRequestReason(method, target);
  if (refusal) throw new ClientError(refusal);

  const params = await readCommandArgs(options.args);
  if (Object.hasOwn(params, 'jsonrpc')) throw envelopeError(target, method);

  await withMcpClient(target, options, async (client) => {
    const result = await client.request(
      method,
      Object.keys(params).length > 0 ? params : undefined
    );
    const output = formatJson(result);

    if (options.outputMode === 'json') {
      console.log(output);
      return;
    }

    console.log(options.maxChars ? truncateOutput(output, options.maxChars) : output);
    const hint = requestHint(target, method, result);
    if (hint) console.log(chalk.dim(`\n${hint}`));
  });
}
