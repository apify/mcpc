/**
 * Unit tests for the x402 payee check
 */

import { X402PaymentRefusedError } from '../../../../src/lib/x402/budget.js';
import {
  X402PayeeError,
  assertPayeeListed,
  payeeRecordNames,
} from '../../../../src/lib/x402/payee-proof.js';

const BASE = 'eip155:8453';
const SERVER = 'https://mcp.apify.com/mcp';
const LISTED = '0xb0F1dB8AeDF5043493c405347167611dD0F0C391';
const OTHER = '0x2E5463ef6A9fFD946e4cff9e91194cfe9c56ad06';

function dnsError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** A resolver that knows the given records, and answers `ENOTFOUND` for every other name. */
function resolver(records: Record<string, string[] | Error>) {
  return vi.fn((name: string): Promise<string[][]> => {
    const found = records[name];
    if (!found) return Promise.reject(dnsError('ENOTFOUND'));
    if (found instanceof Error) return Promise.reject(found);
    return Promise.resolve(found.map((record) => [record]));
  });
}

/** Whether a payment to `payTo` is refused when the server's domain has these records. */
async function isRefused(records: string[], payTo = OTHER): Promise<boolean> {
  const dns = resolver({ '_x402-payto.apify.com': records });
  try {
    await assertPayeeListed(SERVER, payTo, BASE, dns);
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(X402PayeeError);
    return true;
  }
}

describe('payeeRecordNames', () => {
  it('covers the host and its parents, down to two labels', () => {
    expect(payeeRecordNames('https://a.mcp.apify.com:8443/mcp')).toEqual([
      '_x402-payto.a.mcp.apify.com',
      '_x402-payto.mcp.apify.com',
      '_x402-payto.apify.com',
    ]);
  });

  it.each(['http://localhost:3000/mcp', 'http://127.0.0.1/mcp', 'http://[::1]:3000/mcp'])(
    'has nothing to look up for %s',
    (url) => {
      expect(payeeRecordNames(url)).toEqual([]);
    }
  );
});

describe('assertPayeeListed', () => {
  it('pays a listed address, in any letter case', async () => {
    expect(await isRefused([`v=x402payto1; a=${LISTED}`], LISTED)).toBe(false);
    expect(await isRefused([`v=x402payto1; a=${LISTED}`], LISTED.toLowerCase())).toBe(false);
  });

  it('refuses an address the records do not list', async () => {
    expect(await isRefused([`v=x402payto1; a=${LISTED}`])).toBe(true);
  });

  it('refuses a look-alike with the same first and last characters', async () => {
    const lookAlike = '0xb0f463ef6a9ffd946e4cff9e91194cfe9c56c391';
    expect(await isRefused([`v=x402payto1; a=${LISTED}`], lookAlike)).toBe(true);
  });

  it('says which address was asked for and where the records are', async () => {
    const dns = resolver({ '_x402-payto.apify.com': [`v=x402payto1; a=${LISTED}`] });
    const refusal = assertPayeeListed(SERVER, OTHER, BASE, dns);
    await expect(refusal).rejects.toThrow(X402PaymentRefusedError);
    await expect(refusal).rejects.toThrow(
      new RegExp(`mcp\\.apify\\.com asked to be paid at ${OTHER}.*_x402-payto\\.apify\\.com`)
    );
  });

  it('accepts an address listed on any of the names', async () => {
    const dns = resolver({
      '_x402-payto.mcp.apify.com': [`v=x402payto1; a=${LISTED}`],
      '_x402-payto.apify.com': [`v=x402payto1; a=${OTHER}`],
    });
    await assertPayeeListed(SERVER, OTHER, BASE, dns);
  });

  it('joins a record that arrives in pieces', async () => {
    const record = `v=x402payto1; a=${LISTED}`;
    const dns = vi.fn().mockResolvedValue([[record.slice(0, 20), record.slice(20)]]);
    await assertPayeeListed(SERVER, LISTED, BASE, dns);
    await expect(assertPayeeListed(SERVER, OTHER, BASE, dns)).rejects.toThrow(X402PayeeError);
  });

  it.each([
    ['no records', []],
    ['an unrelated TXT record', ['v=spf1 -all']],
    ['a later version of the format', [`v=x402payto2; a=${LISTED}`]],
    ['a record for another network', [`v=x402payto1; c=eip155:137; a=${LISTED}`]],
    ['a record for another kind of address', [`v=x402payto1; n=solana; a=${LISTED}`]],
    ['a record with the same key twice', [`v=x402payto1; a=${LISTED}; a=${LISTED}`]],
    ['a record whose address is not one', ['v=x402payto1; a=0x123']],
  ])('pays when DNS has only %s', async (_case, records) => {
    expect(await isRefused(records)).toBe(false);
  });

  it('ignores text in a record that is not a field', async () => {
    expect(await isRefused([`v=x402payto1; a=${LISTED}; ab; vv;`])).toBe(true);
  });

  it('checks a record made for the network being paid on', async () => {
    const record = `V=x402payto1;C=${BASE} ;A= ${LISTED}`;
    expect(await isRefused([record])).toBe(true);
    expect(await isRefused([record], LISTED)).toBe(false);
  });

  it.each(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED'])(
    'pays when a lookup fails with %s, even if another name lists other addresses',
    async (code) => {
      const dns = resolver({
        '_x402-payto.mcp.apify.com': dnsError(code),
        '_x402-payto.apify.com': [`v=x402payto1; a=${LISTED}`],
      });
      await assertPayeeListed(SERVER, OTHER, BASE, dns);
    }
  );

  it('looks nothing up for a local server', async () => {
    const dns = resolver({});
    await assertPayeeListed('http://localhost:3000/mcp', OTHER, BASE, dns);
    expect(dns).not.toHaveBeenCalled();
  });
});
