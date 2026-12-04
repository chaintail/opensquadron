import type { Address, Rpc, RpcCompiledInstruction, RpcTransaction, Sig } from '@opensquadron/contracts';
import { checkEndpointPair } from '@opensquadron/solana';
import { POOL, PROGRAM } from './wire.ts';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MEMO_PROGRAMS = new Set<string>([
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

// Anchor global instruction discriminators pinned from the F-07 on-chain Jupiter Perps IDL.
const INCREASE_FILL_DISCS: readonly (readonly number[])[] = [
  [67, 147, 53, 23, 43, 57, 16, 67],     // increase_position4
  [114, 55, 106, 140, 199, 221, 32, 112], // increase_position_with_internal_swap
];
const DECREASE_FILL_DISCS: readonly (readonly number[])[] = [
  [185, 161, 114, 175, 96, 148, 3, 170],  // decrease_position4
  [131, 17, 153, 110, 119, 100, 97, 38],  // decrease_position_with_internal_swap
  [108, 18, 203, 209, 227, 103, 65, 165], // decrease_position_with_tpsl
  [2, 111, 200, 231, 35, 65, 123, 235],   // decrease_position_with_tpsl_and_internal_swap
];
const CLOSE_REQUEST_DISCS: readonly (readonly number[])[] = [
  [122, 130, 33, 18, 211, 44, 161, 58],   // close_position_request3
  [121, 68, 162, 28, 216, 47, 200, 66],   // close_position_request2
];

const MAX_HISTORY_SIGNATURES = 25;
const MAX_INSPECTED_TRANSACTIONS = 10;

export type KeeperHistoryVerdict =
  | { status: 'filled'; fillSig: Sig }
  | { status: 'refunded'; refundSig: Sig; reason: string }
  | { status: 'none' }
  | { status: 'mismatch' }
  | { status: 'unavailable' };

/** Strict browser-safe base58 decoder; returns null on invalid characters. */
export function decodeBase58(text: string): Uint8Array | null {
  if (typeof text !== 'string') return null;
  if (text.length === 0) return new Uint8Array(0);
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const out: number[] = [];
  while (value > 0n) {
    out.push(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const ch of text) {
    if (ch !== '1') break;
    out.push(0);
  }
  out.reverse();
  return Uint8Array.from(out);
}

function matchesDisc(bytes: Uint8Array, list: readonly (readonly number[])[]): boolean {
  if (bytes.length < 8) return false;
  return list.some(disc => disc.every((byte, i) => bytes[i] === byte));
}

function extractMemoText(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

export function isHttpEndpoint(endpoint: string): boolean {
  try {
    const protocol = new URL(endpoint).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** Validates that a verified read reported two distinct, independent endpoints. */
export function endpointsAgree(endpoints: readonly [string | undefined, string | undefined]): boolean {
  const [ep0, ep1] = endpoints;
  if (!ep0 || !ep1 || ep0 === ep1) return false;
  if (isHttpEndpoint(ep0) || isHttpEndpoint(ep1)) {
    return isHttpEndpoint(ep0) && isHttpEndpoint(ep1) && checkEndpointPair(ep0, ep1).ok;
  }
  return true;
}

export function isEndpointDisagreementError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code === 'ENDPOINT_MISMATCH' || error.name === 'SigningReadError') return true;
  return /endpoint.*mismatch|endpoints did not match|two independent endpoints must agree|independent rpc domains|endpoints require https/i.test(error.message);
}

/**
 * Classifies one succeeded Solana transaction touching `request` and `position` under the pinned
 * Jupiter Perps program and pool. Returns `'filled'` when a matching increase/decrease keeper
 * instruction ran, `'refunded'` when only `closePositionRequest*` ran, or `null` otherwise.
 */
export function classifyKeeperTransaction(
  tx: RpcTransaction,
  request: Address,
  position: Address,
  increase: boolean,
): { kind: 'filled' } | { kind: 'refunded'; reason: string } | null {
  if (!tx.meta || tx.meta.err !== null) return null;
  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  const allIxs: RpcCompiledInstruction[] = [
    ...tx.transaction.message.instructions,
    ...(tx.meta.innerInstructions ?? []).flatMap(group => group.instructions),
  ];
  const fillDiscs = increase ? INCREASE_FILL_DISCS : DECREASE_FILL_DISCS;
  let hasFill = false;
  let hasClose = false;
  let memoReason: string | null = null;

  for (const ix of allIxs) {
    const program = keys[ix.programIdIndex];
    if (!program) continue;
    if (MEMO_PROGRAMS.has(program)) {
      const raw = decodeBase58(ix.data);
      if (raw && !memoReason) memoReason = extractMemoText(raw);
      continue;
    }
    if (program !== PROGRAM) continue;
    const ixKeys = ix.accounts.map(index => keys[index]);
    if (!ixKeys.includes(POOL) || !ixKeys.includes(request) || !ixKeys.includes(position)) continue;
    const raw = decodeBase58(ix.data);
    if (!raw) continue;
    if (matchesDisc(raw, fillDiscs)) hasFill = true;
    else if (matchesDisc(raw, CLOSE_REQUEST_DISCS)) hasClose = true;
  }

  if (hasFill) return { kind: 'filled' };
  if (hasClose) return { kind: 'refunded', reason: memoReason ?? 'Request closed by keeper without fill' };
  return null;
}

/**
 * Queries the injected `Rpc` client's two-endpoint verified history for the request account's
 * keeper fill or refund transaction. Both endpoints must agree on every signature list and
 * inspected transaction; any disagreement returns `'mismatch'`.
 */
export async function readKeeperHistory(
  rpc: Rpc,
  request: Address,
  position: Address,
  increase: boolean,
  executeSig: Sig,
  minSlot: number,
): Promise<KeeperHistoryVerdict> {
  if (!rpc.getSignaturesForAddressVerified || !rpc.getTransactionVerified) {
    return { status: 'unavailable' };
  }
  let sigRes;
  try {
    sigRes = await rpc.getSignaturesForAddressVerified(request, {
      commitment: 'confirmed',
      limit: MAX_HISTORY_SIGNATURES,
    });
  } catch (error) {
    return isEndpointDisagreementError(error) ? { status: 'mismatch' } : { status: 'unavailable' };
  }
  if (!sigRes.read.match || sigRes.read.endpoints.length !== 2 || !endpointsAgree(sigRes.read.endpoints)) {
    return { status: 'mismatch' };
  }

  const candidates = sigRes.signatures
    .filter(info => info.err === null && info.slot >= minSlot && info.signature !== executeSig)
    .slice(0, MAX_INSPECTED_TRANSACTIONS);

  let refund: { signature: Sig; reason: string } | null = null;
  // Scan all candidates so a separate fill tx is never shadowed by a later closePositionRequest tx.
  for (const info of candidates) {
    let txRes;
    try {
      txRes = await rpc.getTransactionVerified(info.signature, { commitment: 'confirmed' });
    } catch (error) {
      return isEndpointDisagreementError(error) ? { status: 'mismatch' } : { status: 'unavailable' };
    }
    if (!txRes.read.match || txRes.read.endpoints.length !== 2 || !endpointsAgree(txRes.read.endpoints)) {
      return { status: 'mismatch' };
    }
    const tx = txRes.transaction;
    if (!tx || !tx.meta || tx.meta.err !== null || tx.slot < minSlot) continue;
    if (tx.transaction.signatures[0] !== info.signature) continue;
    const verdict = classifyKeeperTransaction(tx, request, position, increase);
    if (!verdict) continue;
    if (verdict.kind === 'filled') {
      return { status: 'filled', fillSig: info.signature };
    }
    if (!refund) {
      refund = { signature: info.signature, reason: verdict.reason };
    }
  }
  if (refund) return { status: 'refunded', refundSig: refund.signature, reason: refund.reason };
  return { status: 'none' };
}
