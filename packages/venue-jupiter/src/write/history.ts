import type { Address, Sig } from '@opensquadron/contracts';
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
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export interface RawKeeperInstruction {
  programIdIndex: number;
  accounts: number[];
  data: string;
}

export interface RawKeeperTransaction {
  slot: number;
  blockTime?: number | null;
  meta: {
    err: unknown;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    innerInstructions?: Array<{ index: number; instructions: RawKeeperInstruction[] }>;
  } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
      instructions: RawKeeperInstruction[];
    };
  };
}

export interface RequestSignatureInfo {
  signature: Sig;
  slot: number;
  err: unknown;
}

export interface KeeperHistoryEndpoint {
  getSignaturesForAddress(
    address: Address,
    options?: { commitment?: 'confirmed' | 'finalized'; limit?: number },
  ): Promise<RequestSignatureInfo[]>;
  getTransaction(signature: Sig): Promise<RawKeeperTransaction | null>;
}

/** Two independent history readers queried in parallel for keeper fill/refund verification. */
export type KeeperHistoryReader = readonly [KeeperHistoryEndpoint, KeeperHistoryEndpoint];

export type EndpointKeeperVerdict =
  | { kind: 'filled'; signature: Sig; slot: number }
  | { kind: 'refunded'; signature: Sig; slot: number; reason: string }
  | { kind: 'none' };

export type PairKeeperVerdict =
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

/**
 * Classifies one succeeded Solana transaction touching `request` and `position` under the pinned
 * Jupiter Perps program and pool. Returns `'filled'` when a matching increase/decrease keeper
 * instruction ran, `'refunded'` when only `closePositionRequest*` ran, or `null` otherwise.
 */
export function classifyKeeperTransaction(
  tx: RawKeeperTransaction,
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
  const allIxs: RawKeeperInstruction[] = [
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

async function evaluateEndpointHistory(
  endpoint: KeeperHistoryEndpoint,
  request: Address,
  position: Address,
  increase: boolean,
  executeSig: Sig,
  minSlot: number,
): Promise<EndpointKeeperVerdict> {
  const sigs = await endpoint.getSignaturesForAddress(request, {
    commitment: 'confirmed',
    limit: MAX_HISTORY_SIGNATURES,
  });
  const candidates = sigs
    .filter(info => info.err === null && info.slot >= minSlot && info.signature !== executeSig)
    .slice(0, MAX_INSPECTED_TRANSACTIONS);

  let refund: { signature: Sig; slot: number; reason: string } | null = null;
  // Scan all candidates so a separate fill tx is never shadowed by a later closePositionRequest tx.
  for (const info of candidates) {
    const tx = await endpoint.getTransaction(info.signature);
    if (!tx || !tx.meta || tx.meta.err !== null || tx.slot < minSlot) continue;
    if (tx.transaction.signatures[0] !== info.signature) continue;
    const verdict = classifyKeeperTransaction(tx, request, position, increase);
    if (!verdict) continue;
    if (verdict.kind === 'filled') {
      return { kind: 'filled', signature: info.signature, slot: tx.slot };
    }
    if (!refund) {
      refund = { signature: info.signature, slot: tx.slot, reason: verdict.reason };
    }
  }
  if (refund) return { kind: 'refunded', ...refund };
  return { kind: 'none' };
}

export function isHttpEndpoint(endpoint: string): boolean {
  try {
    const protocol = new URL(endpoint).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected JSON object');
  return value as Record<string, unknown>;
}

function asInstruction(value: unknown): RawKeeperInstruction {
  const row = asObject(value);
  if (typeof row.programIdIndex !== 'number' || !Number.isSafeInteger(row.programIdIndex) || row.programIdIndex < 0) {
    throw new Error('Invalid instruction programIdIndex');
  }
  if (!Array.isArray(row.accounts) || !row.accounts.every(a => typeof a === 'number' && Number.isSafeInteger(a) && a >= 0)) {
    throw new Error('Invalid instruction accounts');
  }
  if (typeof row.data !== 'string') throw new Error('Invalid instruction data');
  return { programIdIndex: row.programIdIndex, accounts: row.accounts, data: row.data };
}

function parseTransactionResult(value: unknown): RawKeeperTransaction | null {
  if (value === null) return null;
  const row = asObject(value);
  if (typeof row.slot !== 'number' || !Number.isSafeInteger(row.slot) || row.slot < 0) {
    throw new Error('Invalid transaction slot');
  }
  const metaRaw = row.meta === null ? null : asObject(row.meta);
  const txRaw = asObject(row.transaction);
  const msgRaw = asObject(txRaw.message);
  if (!Array.isArray(txRaw.signatures) || !txRaw.signatures.every(s => typeof s === 'string')) {
    throw new Error('Invalid transaction signatures');
  }
  if (!Array.isArray(msgRaw.accountKeys) || !msgRaw.accountKeys.every(k => typeof k === 'string')) {
    throw new Error('Invalid transaction accountKeys');
  }
  if (!Array.isArray(msgRaw.instructions)) throw new Error('Invalid transaction instructions');
  const instructions = msgRaw.instructions.map(asInstruction);

  let meta: RawKeeperTransaction['meta'] = null;
  if (metaRaw) {
    let loadedAddresses: { writable?: string[]; readonly?: string[] } | undefined;
    if (metaRaw.loadedAddresses !== undefined && metaRaw.loadedAddresses !== null) {
      const loaded = asObject(metaRaw.loadedAddresses);
      const writable = loaded.writable === undefined ? undefined
        : Array.isArray(loaded.writable) && loaded.writable.every(k => typeof k === 'string') ? loaded.writable : undefined;
      const readonly = loaded.readonly === undefined ? undefined
        : Array.isArray(loaded.readonly) && loaded.readonly.every(k => typeof k === 'string') ? loaded.readonly : undefined;
      loadedAddresses = { writable, readonly };
    }
    let innerInstructions: Array<{ index: number; instructions: RawKeeperInstruction[] }> | undefined;
    if (metaRaw.innerInstructions !== undefined && metaRaw.innerInstructions !== null) {
      if (!Array.isArray(metaRaw.innerInstructions)) throw new Error('Invalid innerInstructions');
      innerInstructions = metaRaw.innerInstructions.map(group => {
        const g = asObject(group);
        if (typeof g.index !== 'number' || !Array.isArray(g.instructions)) throw new Error('Invalid innerInstruction group');
        return { index: g.index, instructions: g.instructions.map(asInstruction) };
      });
    }
    meta = { err: metaRaw.err ?? null, loadedAddresses, innerInstructions };
  }

  return {
    slot: row.slot,
    blockTime: typeof row.blockTime === 'number' || row.blockTime === null ? row.blockTime : undefined,
    meta,
    transaction: {
      signatures: txRaw.signatures,
      message: { accountKeys: msgRaw.accountKeys, instructions },
    },
  };
}

let rpcId = 0;

/** Read-only JSON-RPC client for request signature history on one HTTP(S) Solana endpoint. */
export function createHttpHistoryEndpoint(
  endpoint: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): KeeperHistoryEndpoint {
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  async function call(method: 'getSignaturesForAddress' | 'getTransaction', params: unknown[]): Promise<unknown> {
    const id = ++rpcId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
      const parsed = asObject(await response.json());
      if (parsed.jsonrpc !== '2.0' || parsed.id !== id) throw new Error('Invalid RPC response envelope');
      if ('error' in parsed) throw new Error('RPC returned error');
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async getSignaturesForAddress(address, opts = {}) {
      const result = await call('getSignaturesForAddress', [
        address,
        { commitment: opts.commitment ?? 'confirmed', limit: opts.limit ?? MAX_HISTORY_SIGNATURES },
      ]);
      if (!Array.isArray(result)) throw new Error('Expected signature array');
      return result.map(item => {
        const row = asObject(item);
        if (typeof row.signature !== 'string' || typeof row.slot !== 'number' || !Number.isSafeInteger(row.slot) || row.slot < 0) {
          throw new Error('Invalid signature entry');
        }
        return { signature: row.signature, slot: row.slot, err: row.err ?? null };
      });
    },
    async getTransaction(signature) {
      const result = await call('getTransaction', [
        signature,
        { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 },
      ]);
      return parseTransactionResult(result);
    },
  };
}

/**
 * Queries two independent endpoints for the request account's keeper fill or refund transaction.
 * Both endpoints must agree on the outcome and keeper signature; any disagreement returns `'mismatch'`.
 */
export async function readKeeperHistoryPair(
  pair: KeeperHistoryReader,
  request: Address,
  position: Address,
  increase: boolean,
  executeSig: Sig,
  minSlot: number,
): Promise<PairKeeperVerdict> {
  const [first, second] = await Promise.allSettled([
    evaluateEndpointHistory(pair[0], request, position, increase, executeSig, minSlot),
    evaluateEndpointHistory(pair[1], request, position, increase, executeSig, minSlot),
  ]);
  if (first.status === 'rejected' && second.status === 'rejected') return { status: 'unavailable' };
  if (first.status === 'rejected' || second.status === 'rejected') {
    const ok = first.status === 'fulfilled' ? first.value : (second as PromiseFulfilledResult<EndpointKeeperVerdict>).value;
    return ok.kind === 'none' ? { status: 'unavailable' } : { status: 'mismatch' };
  }
  const a = first.value;
  const b = second.value;
  if (a.kind === 'none' && b.kind === 'none') return { status: 'none' };
  if (a.kind === 'filled' && b.kind === 'filled' && a.signature === b.signature) {
    return { status: 'filled', fillSig: a.signature };
  }
  if (a.kind === 'refunded' && b.kind === 'refunded' && a.signature === b.signature) {
    return { status: 'refunded', refundSig: a.signature, reason: a.reason };
  }
  return { status: 'mismatch' };
}

/** Validates two HTTP(S) endpoints as an independent pair before querying history on both. */
export function createHttpHistoryPair(
  endpoints: readonly [string, string],
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): KeeperHistoryReader | 'mismatch' | null {
  if (!isHttpEndpoint(endpoints[0]) || !isHttpEndpoint(endpoints[1])) return null;
  if (!checkEndpointPair(endpoints[0], endpoints[1]).ok) return 'mismatch';
  return [
    createHttpHistoryEndpoint(endpoints[0], options),
    createHttpHistoryEndpoint(endpoints[1], options),
  ];
}
