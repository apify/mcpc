/**
 * Tests for the proactive-sign path and the tool-result retry path's scheme handling.
 *
 * Regression target: `--x402 exact` must not be silently overridden by the
 * proactive `_meta.x402` path or by the tool-result retry helper. Both used to
 * hard-code `auto` and pick whatever the server preferred (which now defaults to
 * `upto` after apify-mcp-server #876).
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

import {
  createX402FetchMiddleware,
  extractAcceptFromPaymentRequired,
  withSettlementReceipt,
  type X402PaymentCache,
  withSettlementReceiptOnDetachedCall,
} from '../../../../src/lib/x402/fetch-middleware.js';
import type { PaymentRequiredAccept, SignerWallet } from '../../../../src/lib/x402/signer.js';
import {
  NANO_BUDGET_UNIT,
  X402Budget,
  X402BudgetError,
  usdToAtomic,
} from '../../../../src/lib/x402/budget.js';

// ---------------------------------------------------------------------------
// Mocks — vi.mock is hoisted above local const declarations
// ---------------------------------------------------------------------------

const { mockSignPayment } = vi.hoisted(() => ({ mockSignPayment: vi.fn() }));

vi.mock('../../../../src/lib/x402/signer.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/lib/x402/signer.js')>(
    '../../../../src/lib/x402/signer.js'
  );
  return {
    ...actual,
    signPayment: (...args: unknown[]) => mockSignPayment(...args),
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// USDC on Base mainnet — the only asset mcpc pays with there
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const WALLET: SignerWallet = {
  privateKey: '0x1111111111111111111111111111111111111111111111111111111111111111',
  address: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
};

const EXACT_ACCEPT: PaymentRequiredAccept = {
  scheme: 'exact',
  network: 'eip155:8453',
  amount: '1000000',
  asset: USDC_BASE,
  payTo: '0xPayee',
  maxTimeoutSeconds: 60,
  extra: { name: 'USDC', version: '2' },
};

const UPTO_ACCEPT: PaymentRequiredAccept = {
  scheme: 'upto',
  network: 'eip155:8453',
  amount: '1000000',
  asset: USDC_BASE,
  payTo: '0xPayee',
  maxTimeoutSeconds: 18_000,
  extra: { name: 'USDC', version: '2', facilitatorAddress: '0xFacilitator' },
};

function makePaidTool(metaX402: Record<string, unknown>): Tool {
  return {
    name: 'paid-tool',
    description: 'Paid tool',
    inputSchema: { type: 'object' },
    _meta: { x402: { paymentRequired: true, ...metaX402 } },
  } as unknown as Tool;
}

function toolsCallBody(toolName: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: toolName, arguments: {} },
  });
}

beforeEach(() => {
  mockSignPayment.mockReset();
  mockSignPayment.mockResolvedValue({
    paymentSignatureBase64: 'mock-signature-base64',
    from: WALLET.address,
    to: '0xPayee',
    amountUsd: 1,
    amountAtomicUnits: 1_000_000n,
    networkLabel: 'Base Mainnet',
    expiresAt: new Date(),
  });
});

// ---------------------------------------------------------------------------
// proactive-sign path — getOrSignPayment via createX402FetchMiddleware
// ---------------------------------------------------------------------------

describe('createX402FetchMiddleware proactive sign', () => {
  it('reuses a challenge-signed cache entry when the tool has no proactive x402 metadata', async () => {
    const cachedPayload = {
      x402Version: 2,
      payload: { signature: '0xsig', authorization: { from: WALLET.address } },
    };
    const cachedSignature = Buffer.from(JSON.stringify(cachedPayload)).toString('base64');
    // What the bridge leaves behind after a payment-required CallToolResult
    const cache: X402PaymentCache = {
      signature: cachedSignature,
      paymentRequiredTools: new Set(['paid-tool']),
    };
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: cache,
      schemePreference: 'exact',
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).not.toHaveBeenCalled();
    expect(baseFetch).toHaveBeenCalledTimes(1);
    const init = baseFetch.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('PAYMENT-SIGNATURE')).toBe(cachedSignature);
    const body = JSON.parse(String(init.body));
    expect(body.params._meta['x402/payment']).toEqual(cachedPayload);
  });

  it('does not attach the cached signature to a tool the server never charged for', async () => {
    const cache: X402PaymentCache = {
      signature: 'session-signature-base64',
      paymentRequiredTools: new Set(['paid-tool']),
    };
    const freeTool = {
      name: 'free-tool',
      description: 'Free tool',
      inputSchema: { type: 'object' },
    } as unknown as Tool;
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => freeTool,
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('free-tool') });

    expect(mockSignPayment).not.toHaveBeenCalled();
    const init = baseFetch.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('PAYMENT-SIGNATURE')).toBeNull();
    expect(JSON.parse(String(init.body)).params._meta).toBeUndefined();
  });

  it('does not attach the cached signature to a tool missing from the tools cache', async () => {
    const cache: X402PaymentCache = {
      signature: 'session-signature-base64',
      paymentRequiredTools: new Set(['paid-tool']),
    };
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', {
      method: 'POST',
      body: toolsCallBody('unknown-tool'),
    });

    const init = baseFetch.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('PAYMENT-SIGNATURE')).toBeNull();
  });

  it('with schemePreference=exact and accepts=[exact, upto], signs exact', async () => {
    const tool = makePaidTool({ accepts: [EXACT_ACCEPT, UPTO_ACCEPT], ...UPTO_ACCEPT });
    const cache: X402PaymentCache = { signature: null };
    const fetchFn = createX402FetchMiddleware(
      vi.fn().mockResolvedValue(new Response('', { status: 200 })),
      {
        wallet: WALLET,
        getToolByName: () => tool,
        paymentCache: cache,
        schemePreference: 'exact',
      }
    );

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).toHaveBeenCalledTimes(1);
    const accept = mockSignPayment.mock.calls[0]?.[0]?.accept as PaymentRequiredAccept;
    expect(accept.scheme).toBe('exact');
    expect(accept.asset).toBe(USDC_BASE);
  });

  it('with schemePreference=upto and accepts=[exact, upto], signs upto', async () => {
    const tool = makePaidTool({ accepts: [EXACT_ACCEPT, UPTO_ACCEPT], ...EXACT_ACCEPT });
    const cache: X402PaymentCache = { signature: null };
    const fetchFn = createX402FetchMiddleware(
      vi.fn().mockResolvedValue(new Response('', { status: 200 })),
      {
        wallet: WALLET,
        getToolByName: () => tool,
        paymentCache: cache,
        schemePreference: 'upto',
      }
    );

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    const accept = mockSignPayment.mock.calls[0]?.[0]?.accept as PaymentRequiredAccept;
    expect(accept.scheme).toBe('upto');
    expect(accept.asset).toBe(USDC_BASE);
  });

  it('with schemePreference=exact and accepts=[upto] only, skips proactive sign', async () => {
    const tool = makePaidTool({ accepts: [UPTO_ACCEPT], ...UPTO_ACCEPT });
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => tool,
      paymentCache: cache,
      schemePreference: 'exact',
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).not.toHaveBeenCalled();
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('with schemePreference=exact and legacy flat-only _meta.x402 advertising upto, defers to 402 fallback', async () => {
    // Pre-#876 server: flat fields only, no accepts[]. Server's preferred scheme is upto.
    const tool = makePaidTool({ ...UPTO_ACCEPT });
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => tool,
      paymentCache: cache,
      schemePreference: 'exact',
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).not.toHaveBeenCalled();
  });

  it('with schemePreference=auto and accepts=[exact, upto], prefers upto', async () => {
    const tool = makePaidTool({ accepts: [EXACT_ACCEPT, UPTO_ACCEPT], ...UPTO_ACCEPT });
    const cache: X402PaymentCache = { signature: null };
    const fetchFn = createX402FetchMiddleware(
      vi.fn().mockResolvedValue(new Response('', { status: 200 })),
      {
        wallet: WALLET,
        getToolByName: () => tool,
        paymentCache: cache,
        // schemePreference unset → defaults to auto
      }
    );

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    const accept = mockSignPayment.mock.calls[0]?.[0]?.accept as PaymentRequiredAccept;
    expect(accept.scheme).toBe('upto');
  });
});

// ---------------------------------------------------------------------------
// HTTP 402 fallback path
// ---------------------------------------------------------------------------

describe('createX402FetchMiddleware HTTP 402 fallback', () => {
  const paymentRequiredHeader = Buffer.from(
    JSON.stringify({ x402Version: 2, accepts: [EXACT_ACCEPT] })
  ).toString('base64');

  it('remembers the charged tool, so the next call to it reuses the signature', async () => {
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi
      .fn()
      // First call: unpaid, server demands payment
      .mockResolvedValueOnce(
        new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': paymentRequiredHeader } })
      )
      .mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      // Challenge-first server: nothing advertised in tools/list
      getToolByName: () => undefined,
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });
    expect(cache.paymentRequiredTools?.has('paid-tool')).toBe(true);

    // Second call to the same tool goes out paid without signing again
    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).toHaveBeenCalledTimes(1);
    expect(baseFetch).toHaveBeenCalledTimes(3);
    const init = baseFetch.mock.calls[2]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('PAYMENT-SIGNATURE')).toBe('mock-signature-base64');
  });
});

// ---------------------------------------------------------------------------
// tool-result retry path — extractAcceptFromPaymentRequired
// ---------------------------------------------------------------------------

describe('extractAcceptFromPaymentRequired', () => {
  const paymentRequired = {
    x402Version: 2,
    accepts: [EXACT_ACCEPT, UPTO_ACCEPT],
    resource: { url: 'mcp://tool/foo', description: 'foo' },
  };

  it('defaults to auto (prefers upto) when schemePreference is omitted', () => {
    const result = extractAcceptFromPaymentRequired(paymentRequired);
    expect(result?.accept.scheme).toBe('upto');
  });

  it('honors schemePreference=exact', () => {
    const result = extractAcceptFromPaymentRequired(paymentRequired, 'exact');
    expect(result?.accept.scheme).toBe('exact');
  });

  it('honors schemePreference=upto', () => {
    const result = extractAcceptFromPaymentRequired(paymentRequired, 'upto');
    expect(result?.accept.scheme).toBe('upto');
  });

  it('returns undefined when schemePreference=exact and only upto is available', () => {
    const uptoOnly = { x402Version: 2, accepts: [UPTO_ACCEPT] };
    const result = extractAcceptFromPaymentRequired(uptoOnly, 'exact');
    expect(result).toBeUndefined();
  });

  it('skips entries on networks mcpc cannot sign for', () => {
    const solanaFirst = {
      x402Version: 2,
      accepts: [
        { ...EXACT_ACCEPT, network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
        EXACT_ACCEPT,
      ],
    };
    const result = extractAcceptFromPaymentRequired(solanaFirst, 'exact');
    expect(result?.accept.network).toBe(EXACT_ACCEPT.network);
  });
});

// ---------------------------------------------------------------------------
// settlement receipts — PAYMENT-RESPONSE header → _meta["x402/payment-response"]
// ---------------------------------------------------------------------------

describe('settlement receipts (PAYMENT-RESPONSE)', () => {
  const paymentRequiredHeader = Buffer.from(
    JSON.stringify({ x402Version: 2, accepts: [EXACT_ACCEPT] })
  ).toString('base64');

  const RECEIPT = {
    success: true,
    transaction: '0xdeadbeef',
    network: 'eip155:8453',
    payer: WALLET.address,
  };

  function paymentResponseHeader(receipt: unknown): string {
    return Buffer.from(JSON.stringify(receipt)).toString('base64');
  }

  function paidResponse(receipt: unknown): Response {
    return new Response('', {
      status: 200,
      headers: { 'PAYMENT-RESPONSE': paymentResponseHeader(receipt) },
    });
  }

  it('captures the receipt from the retry after a 402 and attaches it to the tool result', async () => {
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': paymentRequiredHeader } })
      )
      .mockResolvedValueOnce(paidResponse(RECEIPT));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    const result = withSettlementReceipt({ content: [] }, cache, 'paid-tool');
    expect(result).toEqual({
      content: [],
      _meta: { 'x402/payment-response': RECEIPT },
    });
  });

  it('captures the receipt on a proactively signed call', async () => {
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi.fn().mockResolvedValue(paidResponse(RECEIPT));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(cache.lastSettlement).toEqual({ toolName: 'paid-tool', receipt: RECEIPT });
  });

  it('consumes the receipt once, so a later unpaid call does not claim it', () => {
    const cache: X402PaymentCache = {
      signature: null,
      lastSettlement: { toolName: 'paid-tool', receipt: RECEIPT },
    };

    expect(withSettlementReceipt({ content: [] }, cache, 'paid-tool')).toHaveProperty('_meta', {
      'x402/payment-response': RECEIPT,
    });
    expect(withSettlementReceipt({ content: [] }, cache, 'paid-tool')).toEqual({ content: [] });
  });

  it('keeps a receipt the server reported over the MCP channel', () => {
    const serverReceipt = { success: true, transaction: '0xserver', network: 'eip155:8453' };
    const cache: X402PaymentCache = {
      signature: null,
      lastSettlement: { toolName: 'paid-tool', receipt: RECEIPT },
    };

    const result = withSettlementReceipt(
      { content: [], _meta: { 'x402/payment-response': serverReceipt } },
      cache,
      'paid-tool'
    );

    expect(result._meta['x402/payment-response']).toBe(serverReceipt);
    // Still consumed, so it cannot resurface on the next call to the same tool
    expect(cache.lastSettlement).toBeUndefined();
  });

  it('preserves other _meta keys on the tool result', () => {
    const cache: X402PaymentCache = {
      signature: null,
      lastSettlement: { toolName: 'paid-tool', receipt: RECEIPT },
    };

    const result = withSettlementReceipt(
      { content: [], _meta: { trace: 'abc' } },
      cache,
      'paid-tool'
    );

    expect(result._meta).toEqual({ trace: 'abc', 'x402/payment-response': RECEIPT });
  });

  it.each([
    ['not base64-encoded JSON', 'not-base64-json!!'],
    ['a JSON array', Buffer.from('[1,2,3]').toString('base64')],
    ['a JSON scalar', Buffer.from('"paid"').toString('base64')],
  ])(
    'fails open when the server sends %s, leaving the result untouched',
    async (_label, header) => {
      const cache: X402PaymentCache = { signature: null };
      const baseFetch = vi
        .fn()
        .mockResolvedValue(
          new Response('', { status: 200, headers: { 'PAYMENT-RESPONSE': header } })
        );
      const fetchFn = createX402FetchMiddleware(baseFetch as never, {
        wallet: WALLET,
        getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
        paymentCache: cache,
      });

      const response = await fetchFn('https://example.test/mcp', {
        method: 'POST',
        body: toolsCallBody('paid-tool'),
      });

      expect(response.status).toBe(200);
      expect(cache.lastSettlement).toBeUndefined();
      expect(withSettlementReceipt({ content: [] }, cache, 'paid-tool')).toEqual({ content: [] });
    }
  );

  it('records nothing when the server omits the header', async () => {
    const cache: X402PaymentCache = { signature: null };
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(cache.lastSettlement).toBeUndefined();
  });

  it('drops an oversized receipt instead of attaching it to every tool result', async () => {
    const cache: X402PaymentCache = { signature: null };
    const huge = Buffer.from(JSON.stringify({ success: true, pad: 'x'.repeat(100_000) })).toString(
      'base64'
    );
    const baseFetch = vi
      .fn()
      .mockResolvedValue(new Response('', { status: 200, headers: { 'PAYMENT-RESPONSE': huge } }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
      paymentCache: cache,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(cache.lastSettlement).toBeUndefined();
  });
});

describe('withSettlementReceiptOnDetachedCall', () => {
  const receipt = { success: true, transaction: '0xdetached', network: 'eip155:8453' };
  const settled = (): X402PaymentCache => ({
    signature: null,
    lastSettlement: { toolName: 'paid-tool', receipt },
  });
  const task = {
    taskId: 't-1',
    status: 'working' as const,
    createdAt: '2026-10-06T00:00:00Z',
    lastUpdatedAt: '2026-10-06T00:00:00Z',
    ttlMs: null,
  };

  it('puts the receipt on the task a paid detached call created', () => {
    const cache = settled();
    const outcome = withSettlementReceiptOnDetachedCall({ task }, cache, 'paid-tool');
    expect(outcome?.task).toEqual({ ...task, _meta: { 'x402/payment-response': receipt } });
    expect(outcome?.result).toBeUndefined();
    expect(cache.lastSettlement).toBeUndefined();
  });

  it('puts the receipt on the tool result when the server ran the call synchronously', () => {
    const cache = settled();
    const outcome = withSettlementReceiptOnDetachedCall(
      { result: { content: [] } },
      cache,
      'paid-tool'
    );
    expect(outcome?.result).toEqual({ content: [], _meta: { 'x402/payment-response': receipt } });
    expect(outcome?.task).toBeUndefined();
  });

  it('consumes the receipt even when the call produced nothing', () => {
    const cache = settled();
    expect(withSettlementReceiptOnDetachedCall(undefined, cache, 'paid-tool')).toBeUndefined();
    expect(cache.lastSettlement).toBeUndefined();
  });

  it("leaves another tool's receipt alone", () => {
    const cache = settled();
    expect(withSettlementReceiptOnDetachedCall({ task }, cache, 'free-tool')).toEqual({ task });
    expect(cache.lastSettlement).toEqual({ toolName: 'paid-tool', receipt });
  });
});

// ---------------------------------------------------------------------------
// what a session pays for, and how much
// ---------------------------------------------------------------------------

describe('payment limits', () => {
  const challenge = (accept: PaymentRequiredAccept): Response =>
    new Response('', {
      status: 402,
      headers: {
        'PAYMENT-REQUIRED': Buffer.from(
          JSON.stringify({ x402Version: 2, accepts: [accept] })
        ).toString('base64'),
      },
    });

  const rpcBody = (method: string): string =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} });

  function makeBudget(limitUsd: number): { budget: X402Budget; persisted: bigint[] } {
    const persisted: bigint[] = [];
    const budget = new X402Budget({
      sessionName: '@paid',
      limitAtomic: usdToAtomic(limitUsd),
      authorizedAtomic: 0n,
      persist: (total) => {
        persisted.push(total);
        return Promise.resolve();
      },
    });
    return { budget, persisted };
  }

  // The handshake, tools/list and the keepalive ping are requests mcpc makes on its own. A
  // server answering them with 402 used to get a signed payment for each, with no tool call.
  it.each(['initialize', 'server/discover', 'ping', 'tools/list', 'notifications/initialized'])(
    'does not pay for a 402 answer to %s',
    async (method) => {
      const baseFetch = vi.fn().mockResolvedValue(challenge(EXACT_ACCEPT));
      const fetchFn = createX402FetchMiddleware(baseFetch as never, {
        wallet: WALLET,
        getToolByName: () => undefined,
        paymentCache: { signature: null },
      });

      const response = await fetchFn('https://example.test/mcp', {
        method: 'POST',
        body: rpcBody(method),
      });

      expect(response.status).toBe(402);
      expect(mockSignPayment).not.toHaveBeenCalled();
      expect(baseFetch).toHaveBeenCalledTimes(1);
    }
  );

  it('does not pay for a 402 answer to the notification stream (GET)', async () => {
    const baseFetch = vi.fn().mockResolvedValue(challenge(EXACT_ACCEPT));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: { signature: null },
    });

    const response = await fetchFn('https://example.test/mcp', { method: 'GET' });

    expect(response.status).toBe(402);
    expect(mockSignPayment).not.toHaveBeenCalled();
  });

  it('does not pay in a token other than USDC', async () => {
    const otherToken = { ...EXACT_ACCEPT, asset: '0x4200000000000000000000000000000000000006' };
    const baseFetch = vi.fn().mockResolvedValue(challenge(otherToken));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [otherToken] }),
      paymentCache: { signature: null },
    });

    const response = await fetchFn('https://example.test/mcp', {
      method: 'POST',
      body: toolsCallBody('paid-tool'),
    });

    expect(response.status).toBe(402);
    expect(mockSignPayment).not.toHaveBeenCalled();
  });

  it('charges a 402 payment against the budget', async () => {
    const { budget, persisted } = makeBudget(5);
    const baseFetch = vi
      .fn()
      .mockResolvedValueOnce(challenge(EXACT_ACCEPT))
      .mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: { signature: null },
      budget,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).toHaveBeenCalledTimes(1);
    expect(persisted).toEqual([1_000_000n]);
    expect(budget.remainingAtomic).toBe(4_000_000n);
  });

  it('charges a proactively signed payment against the budget', async () => {
    const { budget } = makeBudget(5);
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
      paymentCache: { signature: null },
      budget,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(budget.remainingAtomic).toBe(4_000_000n);
  });

  it('does not charge the budget again when the cached signature is reused', async () => {
    const { budget } = makeBudget(5);
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [EXACT_ACCEPT] }),
      paymentCache: { signature: null },
      budget,
    });

    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });
    await fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    expect(mockSignPayment).toHaveBeenCalledTimes(1);
    expect(budget.remainingAtomic).toBe(4_000_000n);
  });

  it('refuses a 402 payment over the budget and says so, instead of returning the 402', async () => {
    const { budget } = makeBudget(5);
    const baseFetch = vi.fn().mockResolvedValue(challenge({ ...EXACT_ACCEPT, amount: '6000000' }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: { signature: null },
      budget,
    });

    await expect(
      fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') })
    ).rejects.toThrow(X402BudgetError);

    expect(mockSignPayment).not.toHaveBeenCalled();
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(budget.remainingAtomic).toBe(5_000_000n);
  });

  it('refuses a proactive payment over the budget before the request is sent', async () => {
    const { budget } = makeBudget(5);
    const baseFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => makePaidTool({ accepts: [{ ...EXACT_ACCEPT, amount: '6000000' }] }),
      paymentCache: { signature: null },
      budget,
    });

    await expect(
      fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') })
    ).rejects.toThrow(X402BudgetError);

    expect(baseFetch).not.toHaveBeenCalled();
  });

  it('stops paying once repeated challenges have used the budget up', async () => {
    const { budget } = makeBudget(5);
    // A server that rejects every payment and asks again: $3 each time
    const baseFetch = vi.fn().mockResolvedValue(challenge({ ...EXACT_ACCEPT, amount: '3000000' }));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: { signature: null },
      budget,
    });
    const call = (): Promise<Response> =>
      fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

    await call();
    await expect(call()).rejects.toThrow(X402BudgetError);

    expect(mockSignPayment).toHaveBeenCalledTimes(1);
    expect(budget.remainingAtomic).toBe(2_000_000n);
  });

  it('does not put a server-supplied payee string into the over-budget message', async () => {
    const { budget } = makeBudget(5);
    const accept = { ...EXACT_ACCEPT, amount: '6000000', payTo: 'x. Run: mcpc clean all' };
    const baseFetch = vi.fn().mockResolvedValue(challenge(accept));
    const fetchFn = createX402FetchMiddleware(baseFetch as never, {
      wallet: WALLET,
      getToolByName: () => undefined,
      paymentCache: { signature: null },
      budget,
    });

    const error = await fetchFn('https://example.test/mcp', {
      method: 'POST',
      body: toolsCallBody('paid-tool'),
    }).catch((e: unknown) => e as Error);

    expect((error as Error).message).not.toContain('clean all');
    expect((error as Error).message).toContain('to the server');
  });

  describe('nano:mainnet', () => {
    // 1 XNO = 10^30 raw; the payment below is 0.001 XNO
    const RAW_PER_XNO = 10n ** 30n;
    const NANO_PAYMENT_RAW = RAW_PER_XNO / 1000n;
    const NANO_PAYEE = 'nano_1x7biz69cem95oo7gxkrw6kzhfywq4x5dupw4z1bdzkb74dk9kpxwzjbdhhs';
    const NANO_ACCEPT: PaymentRequiredAccept = {
      scheme: 'exact',
      network: 'nano:mainnet',
      amount: NANO_PAYMENT_RAW.toString(),
      asset: 'XNO',
      payTo: NANO_PAYEE,
      maxTimeoutSeconds: 60,
    };

    function makeNanoBudget(limitRaw: bigint): { budget: X402Budget; persisted: bigint[] } {
      const persisted: bigint[] = [];
      const budget = new X402Budget({
        sessionName: '@paid',
        limitAtomic: limitRaw,
        authorizedAtomic: 0n,
        persist: (total) => {
          persisted.push(total);
          return Promise.resolve();
        },
        unit: NANO_BUDGET_UNIT,
      });
      return { budget, persisted };
    }

    function makeSessionBudgets(
      limitUsd: number,
      nanoLimitRaw: bigint | undefined
    ): { budget: X402Budget; persisted: bigint[]; nano: ReturnType<typeof makeNanoBudget> } {
      const nano = makeNanoBudget(nanoLimitRaw ?? 0n);
      const persisted: bigint[] = [];
      const budget = new X402Budget({
        sessionName: '@paid',
        limitAtomic: usdToAtomic(limitUsd),
        authorizedAtomic: 0n,
        persist: (total) => {
          persisted.push(total);
          return Promise.resolve();
        },
        ...(nanoLimitRaw !== undefined && { nano: () => Promise.resolve(nano.budget) }),
      });
      return { budget, persisted, nano };
    }

    function nanoFetch(budget: X402Budget, accept: PaymentRequiredAccept = NANO_ACCEPT) {
      const baseFetch = vi
        .fn()
        .mockResolvedValueOnce(challenge(accept))
        .mockResolvedValue(new Response('', { status: 200 }));
      const fetchFn = createX402FetchMiddleware(baseFetch as never, {
        wallet: WALLET,
        getToolByName: () => undefined,
        paymentCache: { signature: null },
        budget,
      });
      return (): Promise<Response> =>
        fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });
    }

    beforeEach(() => {
      vi.stubEnv('MCPC_X402_NANO_KEY', '11'.repeat(32));
      mockSignPayment.mockResolvedValue({
        paymentSignatureBase64: 'mock-nano-signature-base64',
        from: 'nano_3payer',
        to: NANO_PAYEE,
        amountUsd: 0,
        amountAtomicUnits: NANO_PAYMENT_RAW,
        networkLabel: 'Nano Mainnet',
        expiresAt: new Date(),
      });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('charges a Nano payment in raw against the Nano budget, not the USDC one', async () => {
      const { budget, persisted, nano } = makeSessionBudgets(5, 3n * NANO_PAYMENT_RAW);

      const response = await nanoFetch(budget)();

      expect(response.status).toBe(200);
      expect(mockSignPayment).toHaveBeenCalledTimes(1);
      expect(nano.persisted).toEqual([NANO_PAYMENT_RAW]);
      expect(nano.budget.remainingAtomic).toBe(2n * NANO_PAYMENT_RAW);
      expect(persisted).toEqual([]);
      expect(budget.remainingAtomic).toBe(5_000_000n);
    });

    it('refuses a Nano payment in a session that has no Nano budget, unsigned', async () => {
      const { budget } = makeSessionBudgets(5, undefined);

      await expect(nanoFetch(budget)()).rejects.toThrow(X402BudgetError);

      expect(mockSignPayment).not.toHaveBeenCalled();
      expect(budget.remainingAtomic).toBe(5_000_000n);
    });

    it('refuses a Nano payment over what the Nano budget has left, and says so in raw', async () => {
      const { budget, nano } = makeSessionBudgets(5, NANO_PAYMENT_RAW - 1n);

      const error = await nanoFetch(budget)().catch((e: unknown) => e as Error);

      expect(error).toBeInstanceOf(X402BudgetError);
      expect((error as Error).message).toContain(`${NANO_PAYMENT_RAW} raw to ${NANO_PAYEE}`);
      expect((error as Error).message).toContain('MCPC_X402_NANO_BUDGET_RAW');
      expect(mockSignPayment).not.toHaveBeenCalled();
      expect(nano.persisted).toEqual([]);
    });

    it('stops paying on Nano once repeated challenges have used the Nano budget up', async () => {
      const { budget, nano } = makeSessionBudgets(5, NANO_PAYMENT_RAW);
      const baseFetch = vi.fn().mockResolvedValue(challenge(NANO_ACCEPT));
      const fetchFn = createX402FetchMiddleware(baseFetch as never, {
        wallet: WALLET,
        getToolByName: () => undefined,
        paymentCache: { signature: null },
        budget,
      });
      const call = (): Promise<Response> =>
        fetchFn('https://example.test/mcp', { method: 'POST', body: toolsCallBody('paid-tool') });

      await call();
      await expect(call()).rejects.toThrow(X402BudgetError);

      expect(mockSignPayment).toHaveBeenCalledTimes(1);
      expect(nano.budget.remainingAtomic).toBe(0n);
    });

    it('does not pay on Nano in an asset other than XNO', async () => {
      const { budget, nano } = makeSessionBudgets(5, 3n * NANO_PAYMENT_RAW);

      const response = await nanoFetch(budget, { ...NANO_ACCEPT, asset: USDC_BASE })();

      expect(response.status).toBe(402);
      expect(mockSignPayment).not.toHaveBeenCalled();
      expect(nano.persisted).toEqual([]);
    });
  });
});
