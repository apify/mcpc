/**
 * x402 payment signing logic
 * Reusable module for signing EIP-3009 TransferWithAuthorization (exact scheme)
 * and Permit2 permitWitnessTransferFrom (upto scheme) payments on Base, and Nano
 * state send blocks (exact scheme on nano:mainnet, see nano.ts).
 * Used by both the CLI `x402 sign` command and the fetch middleware.
 */

import {
  base,
  baseSepolia,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  privateKeyToAccount,
  type Hex,
} from './viem.js';
import { ClientError } from '../errors.js';
import { createLogger } from '../logger.js';
import {
  NANO_ASSET,
  NANO_NETWORK,
  createNanoSend,
  isNanoConfigured,
  readNanoConfig,
} from './nano.js';
import type { X402SchemePreference } from '../types.js';

const logger = createLogger('x402-signer');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const X402_VERSION = 2;
const USDC_DECIMALS = 6;

/** Fallback expiry when neither the caller nor the `accept` advertise one. */
export const DEFAULT_PAYMENT_EXPIRY_SECONDS = 3600;

/**
 * Longest validity a server can ask for. `maxTimeoutSeconds` is the server's own number,
 * and an authorization stays redeemable until it expires, so without a bound a server
 * could collect one that is good for decades. A day covers prepaid-style `upto`
 * authorizations that are reused for hours; an explicit `--expiry` is not bound by it.
 */
export const MAX_SERVER_PAYMENT_EXPIRY_SECONDS = 24 * 3600;

/** Canonical Permit2 contract address (CREATE2, same on all EVM chains). */
const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

/** x402 upto scheme Permit2 proxy contract address (vanity: 0x4020…0002). */
const X402_UPTO_PERMIT2_PROXY = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';

/** Clock-skew grace period for validAfter (seconds). */
const VALID_AFTER_CLOCK_SKEW_SECONDS = 600;

/** Maximum uint256 — used for unlimited Permit2 allowance approval. */
const MAX_UINT256 = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');

/** Minimal ERC-20 ABI fragments for allowance / approve. */
const ERC20_ALLOWANCE_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

const ERC20_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ type: 'bool' }],
  },
] as const;

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const UPTO_PERMIT2_WITNESS_TYPES = {
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'Witness' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  Witness: [
    { name: 'to', type: 'address' },
    { name: 'facilitator', type: 'address' },
    { name: 'validAfter', type: 'uint256' },
  ],
} as const;

// ---------------------------------------------------------------------------
// Network configs
// ---------------------------------------------------------------------------

interface NetworkConfig {
  chain: typeof base | typeof baseSepolia;
  networkId: string;
  rpcUrl: string;
  label: string;
  /**
   * The USDC contract on this network — the only asset mcpc pays with. The server names the
   * asset in its payment request; signing for whatever token it names would let it reach
   * any other token the wallet holds (and, for `upto`, get it approved to Permit2).
   */
  usdcAddress: string;
}

const NETWORKS: Record<string, NetworkConfig> = {
  [`eip155:${base.id}`]: {
    chain: base,
    networkId: `eip155:${base.id}`,
    rpcUrl: 'https://mainnet.base.org',
    label: 'Base Mainnet',
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  },
  [`eip155:${baseSepolia.id}`]: {
    chain: baseSepolia,
    networkId: `eip155:${baseSepolia.id}`,
    rpcUrl: 'https://sepolia.base.org',
    label: 'Base Sepolia (testnet)',
    usdcAddress: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  },
};

/** Every network mcpc can sign for, for error messages. */
const SUPPORTED_NETWORKS = [...Object.keys(NETWORKS), NANO_NETWORK];

function isEvmNetwork(network: string): boolean {
  return Object.hasOwn(NETWORKS, network);
}

/**
 * Whether mcpc can sign payments on the given network (CAIP-2 id, e.g. `eip155:8453`).
 * Servers may offer the same price on several chains at once (Base, Solana, ...); only
 * the networks in `NETWORKS` are supported, plus `nano:mainnet` when a Nano key is configured.
 */
export function isSupportedNetwork(network: string): boolean {
  return isEvmNetwork(network) || (network === NANO_NETWORK && isNanoConfigured());
}

/**
 * Whether `asset` is the token mcpc pays with on `network`: USDC on the EVM networks, and
 * nothing else; XNO, the only asset of `nano:mainnet`, when a Nano key is configured.
 * Addresses are compared case-insensitively (checksummed or not).
 */
export function isSupportedAsset(network: string, asset: unknown): boolean {
  if (network === NANO_NETWORK) {
    return isSupportedNetwork(network) && asset === NANO_ASSET;
  }
  return (
    isSupportedNetwork(network) &&
    typeof asset === 'string' &&
    asset.toLowerCase() === NETWORKS[network]?.usdcAddress.toLowerCase()
  );
}

/**
 * The amount a payment request asks for, in atomic units. The server's `amount` must be a
 * positive integer string; anything else (a decimal, a negative, a number) is refused
 * rather than coerced.
 */
export function paymentAmountAtomic(accept: PaymentRequiredAccept): bigint {
  const amount: unknown = accept.amount;
  if (typeof amount !== 'string' || !/^\d{1,78}$/.test(amount) || BigInt(amount) <= 0n) {
    throw new ClientError(
      `Invalid amount in payment requirements: ${JSON.stringify(amount)?.slice(0, 80)}`
    );
  }
  return BigInt(amount);
}

/**
 * How long a signed payment stays valid, in seconds: the caller's override as given, or the
 * server's `maxTimeoutSeconds` bounded by `MAX_SERVER_PAYMENT_EXPIRY_SECONDS`. A missing or
 * non-numeric server value (a string would otherwise be concatenated to the timestamp)
 * falls back to the default.
 */
function resolveExpirySeconds(input: SignPaymentInput): number {
  if (input.expiryOverrideSecs) {
    return input.expiryOverrideSecs;
  }
  const requested: unknown = input.accept.maxTimeoutSeconds;
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_PAYMENT_EXPIRY_SECONDS;
  }
  return Math.min(Math.floor(requested), MAX_SERVER_PAYMENT_EXPIRY_SECONDS);
}

/** Refuse to sign for anything but USDC on a supported EVM network, or XNO on Nano. */
function assertSupportedAsset(accept: PaymentRequiredAccept): void {
  if (!isSupportedAsset(accept.network, accept.asset)) {
    const expected =
      accept.network === NANO_NETWORK
        ? `XNO on ${NANO_NETWORK} (asset "${NANO_ASSET}")`
        : `USDC (${NETWORKS[accept.network]?.usdcAddress ?? 'unsupported network'})`;
    throw new ClientError(
      `Unsupported asset in payment requirements: ${String(accept.asset).slice(0, 80)} on ${accept.network}. ` +
        `mcpc pays only in ${expected}.`
    );
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PaymentRequiredAccept {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string; facilitatorAddress?: string };
}

export interface PaymentRequiredHeader {
  x402Version: number;
  resource?: { url?: string; description?: string; mimeType?: string };
  accepts: PaymentRequiredAccept[];
}

export type SchemePreference = X402SchemePreference;

/** Minimal wallet info needed for signing */
export interface SignerWallet {
  privateKey: string; // Hex with 0x prefix
  address: string;
}

export interface SignPaymentInput {
  wallet: SignerWallet;
  accept: PaymentRequiredAccept;
  resource?: PaymentRequiredHeader['resource'];
  /** Override amount in atomic units (default: from accept.amount) */
  amountOverride?: bigint;
  /** Override expiry in seconds (default: `accept.maxTimeoutSeconds` or `DEFAULT_PAYMENT_EXPIRY_SECONDS`) */
  expiryOverrideSecs?: number;
  /**
   * For the upto scheme: skip the on-chain Permit2 allowance check & auto-approval.
   * Default false — the signer will check `USDC.allowance(wallet, PERMIT2)` and submit a
   * one-time `USDC.approve(PERMIT2, MAX_UINT256)` transaction if the allowance is short of
   * the amount being authorized. Pass `true` if you've already approved or want to manage
   * approvals yourself.
   */
  skipPermit2Approval?: boolean;
}

export interface SignPaymentResult {
  /** Base64-encoded payment signature header value */
  paymentSignatureBase64: string;
  /** Signer address */
  from: string;
  /** Recipient address */
  to: string;
  /** Amount in USD (0 for Nano, which is not a USD asset) */
  amountUsd: number;
  /** Amount in atomic units */
  amountAtomicUnits: bigint;
  /** Network label */
  networkLabel: string;
  /** Expiry timestamp */
  expiresAt: Date;
}

// ---------------------------------------------------------------------------
// Crypto helpers
// ---------------------------------------------------------------------------

function randomBytes32(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return ('0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')) as Hex;
}

/**
 * 256-bit random nonce for Permit2, encoded as a uint256 *decimal* string.
 *
 * Permit2 (used by the upto scheme) expects a uint256 nonce — distinct from
 * EIP-3009's `bytes32` nonce. Sending the hex-encoded form to a strict facilitator
 * (e.g. CDP) makes the whole `permit2Authorization` payload fail JSON-schema validation.
 *
 * Matches the official x402 SDK's `createPermit2Nonce()` byte-for-byte.
 */
function randomPermit2Nonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return BigInt(hex).toString();
}

// ---------------------------------------------------------------------------
// Scheme selection
// ---------------------------------------------------------------------------

// Only accepts on a network the wallet can pay on are selectable, so a server that lists
// several networks gets paid on one mcpc supports (Nano only when a Nano key is configured).
function isValidExactAccept(a: PaymentRequiredAccept): boolean {
  return (
    a.scheme === 'exact' &&
    Boolean(a.payTo && a.amount && a.network && a.asset) &&
    isSupportedAsset(a.network, a.asset)
  );
}

function isValidUptoAccept(a: PaymentRequiredAccept): boolean {
  return (
    a.scheme === 'upto' &&
    Boolean(a.payTo && a.amount && a.network && a.asset) &&
    Boolean(a.extra?.facilitatorAddress) &&
    isEvmNetwork(a.network) &&
    isSupportedAsset(a.network, a.asset)
  );
}

/**
 * Select the best accept entry from the array based on user preference.
 *
 * - `auto`   → prefer valid `upto`, fallback to valid `exact`
 * - `upto`   → require valid `upto`; undefined if none
 * - `exact`  → require valid `exact`; undefined if none
 *
 * Entries on networks mcpc cannot sign for (see `isSupportedNetwork`) or in a token other
 * than USDC (see `isSupportedAsset`) are skipped, so a server that lists a Solana option
 * before the Base one still gets a Base payment.
 */
export function selectAcceptEntry(
  accepts: PaymentRequiredAccept[],
  preference: SchemePreference = 'auto'
): PaymentRequiredAccept | undefined {
  if (preference === 'upto') {
    return accepts.find(isValidUptoAccept);
  }
  if (preference === 'exact') {
    return accepts.find(isValidExactAccept);
  }
  // auto: prefer upto, fallback exact
  const upto = accepts.find(isValidUptoAccept);
  if (upto) return upto;
  return accepts.find(isValidExactAccept);
}

// ---------------------------------------------------------------------------
// PAYMENT-REQUIRED header parsing
// ---------------------------------------------------------------------------

/**
 * Parse a base64-encoded PAYMENT-REQUIRED header value.
 * Returns the parsed header and the selected accept entry based on scheme preference.
 */
export function parsePaymentRequired(
  base64Value: string,
  schemePreference: SchemePreference = 'auto'
): {
  header: PaymentRequiredHeader;
  accept: PaymentRequiredAccept;
} {
  let decoded: string;
  try {
    decoded = Buffer.from(base64Value, 'base64').toString('utf-8');
  } catch {
    throw new ClientError('Failed to base64-decode the PAYMENT-REQUIRED value.');
  }

  let header: PaymentRequiredHeader;
  try {
    header = JSON.parse(decoded) as PaymentRequiredHeader;
  } catch {
    throw new ClientError('PAYMENT-REQUIRED header is not valid JSON after base64 decoding.');
  }

  if (!header.accepts || !Array.isArray(header.accepts) || header.accepts.length === 0) {
    throw new ClientError('PAYMENT-REQUIRED header has no "accepts" entries.');
  }

  const accept = selectAcceptEntry(header.accepts, schemePreference);
  if (!accept) {
    const requested = schemePreference === 'auto' ? 'exact or upto' : schemePreference;
    const offered = header.accepts.map((a) => `${a.scheme} on ${a.network}`).join(', ');
    const nanoHint =
      header.accepts.some((a) => a.network === NANO_NETWORK) && !isNanoConfigured()
        ? ` (set MCPC_X402_NANO_KEY to pay on ${NANO_NETWORK})`
        : '';
    throw new ClientError(
      `No valid "${requested}" scheme on a supported network found in PAYMENT-REQUIRED accepts. ` +
        `Offered: ${offered}. Supported networks: ${Object.keys(NETWORKS).join(', ')} (USDC only), ` +
        `${NANO_NETWORK} (XNO)${nanoHint}`
    );
  }

  if (!accept.payTo || !accept.amount || !accept.network || !accept.asset) {
    throw new ClientError(
      'PAYMENT-REQUIRED accept entry is missing required fields (payTo, amount, network, asset).'
    );
  }

  return { header, accept };
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/**
 * Sign an x402 payment and return a base64-encoded PAYMENT-SIGNATURE header value.
 * Delegates to scheme-specific signers based on `accept.scheme`.
 */
export async function signPayment(input: SignPaymentInput): Promise<SignPaymentResult> {
  const { accept } = input;
  logger.debug(
    `Signing x402 payment: scheme=${accept.scheme} network=${accept.network} amount=${accept.amount} asset=${accept.asset} payTo=${accept.payTo} facilitator=${accept.extra?.facilitatorAddress ?? '<n/a>'}`
  );
  if (accept.network === NANO_NETWORK) {
    if (accept.scheme !== 'exact') {
      throw new ClientError(`Unsupported x402 scheme on ${NANO_NETWORK}: ${accept.scheme}`);
    }
    return signNanoExactPayment(input);
  }
  if (accept.scheme === 'upto') {
    return signUptoPayment(input);
  }
  if (accept.scheme === 'exact') {
    return signExactPayment(input);
  }
  throw new ClientError(`Unsupported x402 scheme: ${accept.scheme}`);
}

/**
 * Sign an x402 `exact` scheme payment on Nano: a state send block, signed but not broadcast.
 * Refuses unless the amount is within `MCPC_X402_NANO_MAX_RAW`.
 */
async function signNanoExactPayment(input: SignPaymentInput): Promise<SignPaymentResult> {
  const { accept, resource } = input;
  if (input.amountOverride !== undefined) {
    throw new ClientError(
      `--amount is in USD and does not apply to ${NANO_NETWORK}; the amount comes from the payment requirements.`
    );
  }
  assertSupportedAsset(accept);
  const amountAtomicUnits = paymentAmountAtomic(accept);

  const config = readNanoConfig();
  if (amountAtomicUnits > config.maxAmountRaw) {
    throw new ClientError(
      `Refusing to sign a Nano payment of ${amountAtomicUnits} raw: it exceeds MCPC_X402_NANO_MAX_RAW (${config.maxAmountRaw} raw).`
    );
  }

  const expirySeconds = resolveExpirySeconds(input);

  const { block, hash } = await createNanoSend({
    privateKey: config.privateKey,
    payTo: accept.payTo,
    amountRaw: amountAtomicUnits,
    rpcUrl: config.rpcUrl,
  });

  const paymentPayload = {
    x402Version: X402_VERSION,
    resource: resource ?? {
      url: 'https://mcp.apify.com/mcp',
      description: 'MCP Server',
      mimeType: 'application/json',
    },
    payload: { hash, block },
    accepted: {
      scheme: 'exact',
      network: NANO_NETWORK,
      asset: accept.asset,
      amount: amountAtomicUnits.toString(),
      payTo: accept.payTo,
      maxTimeoutSeconds: expirySeconds,
    },
  };

  return {
    paymentSignatureBase64: Buffer.from(JSON.stringify(paymentPayload)).toString('base64'),
    from: block.account,
    to: accept.payTo,
    amountUsd: 0,
    amountAtomicUnits,
    networkLabel: 'Nano Mainnet',
    // The block itself never expires; this is the window the server asked to settle in
    expiresAt: new Date(Date.now() + expirySeconds * 1000),
  };
}

/**
 * Sign an x402 `exact` scheme payment using EIP-3009 TransferWithAuthorization.
 */
async function signExactPayment(input: SignPaymentInput): Promise<SignPaymentResult> {
  const { wallet, accept, resource } = input;

  // Resolve network
  const networkConfig = NETWORKS[accept.network];
  if (!networkConfig) {
    throw new ClientError(
      `Unknown network "${accept.network}" in payment requirements. Supported: ${SUPPORTED_NETWORKS.join(', ')}`
    );
  }

  assertSupportedAsset(accept);

  // Resolve amount
  const amountAtomicUnits = input.amountOverride ?? paymentAmountAtomic(accept);
  const amountUsd = Number(amountAtomicUnits) / 10 ** USDC_DECIMALS;

  // Resolve expiry
  const expirySeconds = resolveExpirySeconds(input);

  // EIP-3009 domain
  const eip3009Name = accept.extra?.name ?? 'USDC';
  const eip3009Version = accept.extra?.version ?? '2';

  // Sign
  const account = privateKeyToAccount(wallet.privateKey as Hex);
  const walletClient = createWalletClient({
    account,
    chain: networkConfig.chain,
    transport: http(networkConfig.rpcUrl),
  });

  const nonce = randomBytes32();
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + expirySeconds);

  const signature = await walletClient.signTypedData({
    domain: {
      name: eip3009Name,
      version: eip3009Version,
      chainId: networkConfig.chain.id,
      verifyingContract: accept.asset as Hex,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: account.address,
      to: accept.payTo as Hex,
      value: amountAtomicUnits,
      validAfter: 0n,
      validBefore,
      nonce,
    },
  });

  // Build x402 payload
  const paymentPayload = {
    x402Version: X402_VERSION,
    resource: resource ?? {
      url: 'https://mcp.apify.com/mcp',
      description: 'MCP Server',
      mimeType: 'application/json',
    },
    payload: {
      signature,
      authorization: {
        from: account.address,
        to: accept.payTo,
        value: amountAtomicUnits.toString(),
        validAfter: '0',
        validBefore: validBefore.toString(),
        nonce,
      },
    },
    accepted: {
      scheme: 'exact',
      network: networkConfig.networkId,
      asset: accept.asset,
      amount: amountAtomicUnits.toString(),
      payTo: accept.payTo,
      maxTimeoutSeconds: expirySeconds,
      extra: { name: eip3009Name, version: eip3009Version },
    },
  };

  const paymentSignatureBase64 = Buffer.from(JSON.stringify(paymentPayload)).toString('base64');

  return {
    paymentSignatureBase64,
    from: account.address,
    to: accept.payTo,
    amountUsd,
    amountAtomicUnits,
    networkLabel: networkConfig.label,
    expiresAt: new Date(Number(validBefore) * 1000),
  };
}

/**
 * Ensures the wallet has approved Permit2 to spend at least `requiredAmount` of `tokenAddress`.
 * If the existing allowance is short, sends a one-time `approve(PERMIT2, MAX_UINT256)` transaction
 * and waits for confirmation. Logs each step. Idempotent — if allowance is already sufficient,
 * does nothing.
 *
 * Required because the upto scheme uses Permit2 (`permitWitnessTransferFrom`), which can only
 * pull tokens that the wallet has previously approved Permit2 to spend.
 * Spec: https://github.com/coinbase/x402/blob/main/specs/schemes/upto/scheme_upto_evm.md#phase-1-one-time-gas-approval
 */
async function ensurePermit2Allowance(params: {
  wallet: SignerWallet;
  tokenAddress: Hex;
  requiredAmount: bigint;
  networkConfig: NetworkConfig;
}): Promise<{ approveTxHash?: Hex; previousAllowance: bigint; newAllowance: bigint }> {
  const { wallet, tokenAddress, requiredAmount, networkConfig } = params;
  const walletAddress = getAddress(wallet.address) as Hex;
  const permit2 = getAddress(PERMIT2_ADDRESS) as Hex;

  const publicClient = createPublicClient({
    chain: networkConfig.chain,
    transport: http(networkConfig.rpcUrl),
  });

  const currentAllowance = (await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ALLOWANCE_ABI,
    functionName: 'allowance',
    args: [walletAddress, permit2],
  })) as bigint;

  if (currentAllowance >= requiredAmount) {
    logger.debug(
      `Permit2 allowance sufficient (${currentAllowance.toString()} >= ${requiredAmount.toString()})`
    );
    return { previousAllowance: currentAllowance, newAllowance: currentAllowance };
  }

  logger.info(
    `Permit2 allowance is ${currentAllowance.toString()} < ${requiredAmount.toString()} required. Submitting one-time approve(MAX_UINT256) transaction…`
  );

  const account = privateKeyToAccount(wallet.privateKey as Hex);
  const walletClient = createWalletClient({
    account,
    chain: networkConfig.chain,
    transport: http(networkConfig.rpcUrl),
  });

  const approveData = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [permit2, MAX_UINT256],
  });

  const approveTxHash = await walletClient.sendTransaction({
    to: tokenAddress,
    data: approveData,
  });

  logger.info(`Permit2 approve tx submitted: ${approveTxHash}. Waiting for confirmation…`);

  const receipt = await publicClient.waitForTransactionReceipt({ hash: approveTxHash });
  if (receipt.status !== 'success') {
    throw new ClientError(
      `Permit2 approve transaction reverted on-chain: ${approveTxHash}. Inspect at ${networkConfig.label} explorer.`
    );
  }

  // Re-read to confirm.
  const newAllowance = (await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ALLOWANCE_ABI,
    functionName: 'allowance',
    args: [walletAddress, permit2],
  })) as bigint;

  logger.info(
    `Permit2 approve confirmed in block ${receipt.blockNumber}. New allowance: ${newAllowance.toString()}`
  );

  return { approveTxHash, previousAllowance: currentAllowance, newAllowance };
}

/**
 * Sign an x402 `upto` scheme payment using Permit2 permitWitnessTransferFrom.
 * The payer authorizes a maximum amount; the facilitator settles the actual usage later.
 *
 * Before signing, this checks `USDC.allowance(wallet, PERMIT2)` and, if insufficient, submits
 * a one-time `USDC.approve(PERMIT2, MAX_UINT256)` transaction so the upto scheme can actually
 * settle on-chain. Pass `skipPermit2Approval: true` to bypass the check.
 */
async function signUptoPayment(input: SignPaymentInput): Promise<SignPaymentResult> {
  const { wallet, accept, resource } = input;

  // Resolve network
  const networkConfig = NETWORKS[accept.network];
  if (!networkConfig) {
    throw new ClientError(
      `Unknown network "${accept.network}" in payment requirements. Supported: ${SUPPORTED_NETWORKS.join(', ')}`
    );
  }

  assertSupportedAsset(accept);

  // Resolve amount (max authorization cap)
  const amountAtomicUnits = input.amountOverride ?? paymentAmountAtomic(accept);
  const amountUsd = Number(amountAtomicUnits) / 10 ** USDC_DECIMALS;

  // Resolve expiry
  const expirySeconds = resolveExpirySeconds(input);

  // Validate facilitator address (required by upto scheme for witness binding)
  const facilitatorAddress = accept.extra?.facilitatorAddress;
  if (!facilitatorAddress) {
    throw new ClientError(
      'upto scheme requires facilitatorAddress in paymentRequirements.extra. ' +
        'Ensure the server is configured with an upto facilitator.'
    );
  }

  // EIP-3009 metadata (used for token contract identification in extra)
  const tokenName = accept.extra?.name ?? 'USDC';
  const tokenVersion = accept.extra?.version ?? '2';

  // Ensure Permit2 has sufficient ERC-20 allowance from the payer's wallet.
  // Without this, the on-chain settle will revert. One-time setup per (wallet, token).
  if (!input.skipPermit2Approval) {
    await ensurePermit2Allowance({
      wallet,
      tokenAddress: getAddress(accept.asset) as Hex,
      requiredAmount: amountAtomicUnits,
      networkConfig,
    });
  }

  // Sign with Permit2 domain (NOT the token contract domain)
  const account = privateKeyToAccount(wallet.privateKey as Hex);
  const walletClient = createWalletClient({
    account,
    chain: networkConfig.chain,
    transport: http(networkConfig.rpcUrl),
  });

  // Permit2 expects a uint256 nonce as a *decimal* string — NOT a bytes32 hex string
  // like EIP-3009 uses. Strict facilitators (CDP) reject the hex form with a misleading
  // "schema requires authorization, transaction" error.
  const nonce = randomPermit2Nonce();
  const now = Math.floor(Date.now() / 1000);
  const validAfter = (now - VALID_AFTER_CLOCK_SKEW_SECONDS).toString();
  const deadline = (now + expirySeconds).toString();

  if (BigInt(deadline) <= BigInt(validAfter)) {
    throw new ClientError(
      `Invalid time window: deadline (${deadline}) must be after validAfter (${validAfter}). ` +
        `Check that maxTimeoutSeconds (${accept.maxTimeoutSeconds}) is positive.`
    );
  }

  const chainId = networkConfig.chain.id;

  const signature = await walletClient.signTypedData({
    domain: {
      name: 'Permit2',
      chainId,
      verifyingContract: PERMIT2_ADDRESS as Hex,
    },
    types: UPTO_PERMIT2_WITNESS_TYPES,
    primaryType: 'PermitWitnessTransferFrom',
    message: {
      permitted: {
        token: getAddress(accept.asset),
        amount: amountAtomicUnits,
      },
      spender: getAddress(X402_UPTO_PERMIT2_PROXY),
      nonce: BigInt(nonce),
      deadline: BigInt(deadline),
      witness: {
        to: getAddress(accept.payTo),
        facilitator: getAddress(facilitatorAddress),
        validAfter: BigInt(validAfter),
      },
    },
  });

  // Build x402 payload
  const paymentPayload = {
    x402Version: X402_VERSION,
    resource: resource ?? {
      url: 'https://mcp.apify.com/mcp',
      description: 'MCP Server',
      mimeType: 'application/json',
    },
    payload: {
      signature,
      permit2Authorization: {
        permitted: {
          token: getAddress(accept.asset),
          amount: amountAtomicUnits.toString(),
        },
        from: account.address,
        spender: X402_UPTO_PERMIT2_PROXY,
        nonce,
        deadline,
        witness: {
          to: getAddress(accept.payTo),
          facilitator: getAddress(facilitatorAddress),
          validAfter,
        },
      },
    },
    accepted: {
      scheme: 'upto',
      network: networkConfig.networkId,
      asset: accept.asset,
      amount: amountAtomicUnits.toString(),
      payTo: accept.payTo,
      maxTimeoutSeconds: expirySeconds,
      // `facilitatorAddress` is guaranteed non-empty here — the early throw above rejects
      // an upto accept without it. Spread-with-guard would be dead code.
      extra: { name: tokenName, version: tokenVersion, facilitatorAddress },
    },
  };

  const paymentSignatureBase64 = Buffer.from(JSON.stringify(paymentPayload)).toString('base64');

  return {
    paymentSignatureBase64,
    from: account.address,
    to: accept.payTo,
    amountUsd,
    amountAtomicUnits,
    networkLabel: networkConfig.label,
    expiresAt: new Date(Number(deadline) * 1000),
  };
}
