/**
 * Checks the payee of an x402 payment against the server's own DNS
 *
 * The server names the payee of every payment, so whoever takes over a server can put
 * their own address there, and the budget only bounds what that costs. A seller can list
 * the addresses it is paid at in a TXT record, which someone holding just the web server
 * usually cannot edit:
 *
 *   _x402-payto.example.com  TXT  "v=x402payto1; a=0x…"
 *
 * If the records list addresses for the network and the payee is not one of them, the
 * payment is refused. Everything else is paid as before: no record (most servers), a record
 * mcpc cannot use, a failed lookup. The name looked up comes from the URL the user connected
 * to, never from the payment request, and nothing is fetched from the server.
 *
 * Parent domains are read down to two labels without a public suffix list. The check can only
 * refuse a payment, so a record on a shared parent (say, a hosting platform's own domain) can
 * at worst stop payments to servers under it, never let through one that is refused today.
 *
 * Record format: https://github.com/x402-foundation/x402/pull/4524 (a proposal)
 */

import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createLogger } from '../logger.js';
import { X402PaymentRefusedError } from './budget.js';

const logger = createLogger('x402-payee');

/** A lookup runs once per signed payment; a slow resolver must not hold the tool call. */
const DNS_TIMEOUT_MILLIS = 2000;

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;

/** Resolves the TXT records of a name; rejects with `ENOTFOUND` or `ENODATA` when it has none. */
export type ResolveTxt = (name: string) => Promise<string[][]>;

/** The server's DNS lists addresses to pay, and the one it asked for is not among them. */
export class X402PayeeError extends X402PaymentRefusedError {
  constructor(message: string) {
    super(message);
    this.name = 'X402PayeeError';
  }
}

/**
 * The names a record for `serverUrl` can be at: its host and each parent domain down to two
 * labels, since a record on `example.com` covers `mcp.example.com`. Empty for a server with
 * no public name (localhost, an IP address).
 */
export function payeeRecordNames(serverUrl: string): string[] {
  const host = new URL(serverUrl).hostname.toLowerCase().replace(/\.$/, '');
  if (isIP(host.replace(/^\[|\]$/g, ''))) {
    return [];
  }
  const labels = host.split('.');
  return labels.slice(0, -1).map((_, i) => `_x402-payto.${labels.slice(i).join('.')}`);
}

/**
 * The address a TXT record lists for `network`, lowercased, or undefined when the record is
 * something else, is malformed, or is for another network or kind of address. A record without
 * `c` covers every EVM network. A repeated key makes a record malformed: readers could
 * disagree on which value counts.
 */
function addressForNetwork(record: string, network: string): string | undefined {
  const fields = new Map<string, string>();
  for (const part of record.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    if (!key) continue;
    if (fields.has(key)) return undefined;
    fields.set(key, part.slice(separator + 1).trim());
  }
  if (fields.get('v') !== 'x402payto1') return undefined;
  if ((fields.get('n') ?? 'eip155').toLowerCase() !== 'eip155') return undefined;
  if ((fields.get('c') ?? network) !== network) return undefined;
  const address = fields.get('a')?.toLowerCase() ?? '';
  return EVM_ADDRESS.test(address) ? address : undefined;
}

/**
 * Refuse a payee that the server's DNS records rule out.
 *
 * @throws X402PayeeError when the records list addresses for `network` and `payTo` is not one
 */
export async function assertPayeeListed(
  serverUrl: string,
  payTo: string,
  network: string,
  resolveTxt: ResolveTxt = systemResolveTxt
): Promise<void> {
  const names = payeeRecordNames(serverUrl);
  // Signing rejects anything that is not an address
  if (names.length === 0 || !EVM_ADDRESS.test(payTo.toLowerCase())) {
    return;
  }

  let answers: string[][][];
  try {
    answers = await Promise.all(names.map((name) => lookUp(name, resolveTxt)));
  } catch (error) {
    // Even if another name answered: the one that failed may be where this payee is listed
    logger.warn('Could not look up who to pay, paying without checking the payee:', error);
    return;
  }
  // A TXT record longer than 255 bytes arrives in pieces
  const listed = answers
    .flat()
    .map((chunks) => addressForNetwork(chunks.join(''), network))
    .filter((address) => address !== undefined);

  if (listed.length === 0 || listed.includes(payTo.toLowerCase())) {
    return;
  }
  const { host } = new URL(serverUrl);
  throw new X402PayeeError(
    `x402 payment not made: ${host} asked to be paid at ${payTo}, which is not one of the ` +
      `addresses its DNS lists for payments (TXT records at ${names.join(', ')}). The server ` +
      `may have been tampered with, so check with its operator before paying`
  );
}

/** The TXT records of a name; none when the name or the record type does not exist. */
async function lookUp(name: string, resolveTxt: ResolveTxt): Promise<string[][]> {
  try {
    return await resolveTxt(name);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      return [];
    }
    throw error;
  }
}

function systemResolveTxt(name: string): Promise<string[][]> {
  return new Resolver({ timeout: DNS_TIMEOUT_MILLIS, tries: 1 }).resolveTxt(name);
}
