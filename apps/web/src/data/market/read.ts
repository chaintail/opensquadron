/**
 * Two optional display-only reads. A server receives only the same mint addresses already
 * requested for pricing. The device asks its configured RPC pair only for pinned oracle accounts.
 * No addresses of wallets, proposals or vaults belong in either request.
 */
import type { AccountInfo } from "@opensquadron/contracts";
import { KEYLESS_ASSETS, PYTH_RECEIVER_PROGRAM, WRAPPED_SOL_MINT, decodePriceUpdateV2 } from "@opensquadron/market/keyless";
import { SolanaRpc, checkEndpointPair } from "@opensquadron/solana";
import { normalizeOrigin } from "../../app/settings.ts";
import { LiveDataError, serverRateLimited } from "../live/errors.ts";
import { bytes, verified } from "../live/verified.ts";
import { MAX_MINTS, parseComposite, priceKey, quote } from "./prices.ts";
import type { Composite, Quote } from "./prices.ts";

export interface PriceConfig {
  server: string;
  rpcPair?: readonly [string, string] | undefined;
}

export type ReadStatus = "off" | "ok" | "unavailable" | "mismatch" | "limited";
export interface ReadResult<T> {
  byMint: Record<string, T>;
  status: ReadStatus;
  retryAt?: number;
}
export interface PriceData {
  hosted: ReadResult<Composite>;
  oracle: ReadResult<Quote>;
}

const DEADLINE_MS = 8_000;
const BYTE_LIMIT = 512 * 1024;
export function requestMints(keys: readonly string[]): string[] {
  return [...new Set(keys.filter(priceKey))].slice(0, MAX_MINTS).sort();
}

function feeds(mints: readonly string[]) {
  return KEYLESS_ASSETS.filter((asset) => mints.includes(asset.mint) || (asset.mint === WRAPPED_SOL_MINT && mints.includes("SOL")));
}

export function activeReads(config: PriceConfig, mints: readonly string[]) {
  const hosted = mints.length > 0 && !!normalizeOrigin(config.server);
  const oracle = !!config.rpcPair && feeds(mints).length > 0 && checkEndpointPair(...config.rpcPair).ok;
  return { hosted, oracle };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > BYTE_LIMIT) {
    await response.body?.cancel();
    throw new Error("Price response unavailable.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let data = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > BYTE_LIMIT) {
        await reader.cancel();
        throw new Error("Price response too large.");
      }
      data += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(data + decoder.decode());
}

async function hosted(origin: string, mints: string[], request: typeof fetch): Promise<Record<string, Composite>> {
  const url = new URL("/v1/market/composite", origin);
  url.searchParams.set("mints", mints.join(","));
  const response = await request(url);
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw serverRateLimited(response);
    throw new Error("Market server unavailable.");
  }
  const input = await boundedJson(response);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Malformed price map.");
  const byMint: Record<string, Composite> = {};
  for (const mint of mints) if (Object.hasOwn(input, mint)) byMint[mint] = parseComposite((input as Record<string, unknown>)[mint]);
  return byMint;
}

/** The feed, program owner, full verification level and publication time must match the on-chain format. */
export function observedPrices(mints: readonly string[], rows: readonly (AccountInfo | null)[], now: number): Record<string, Quote> {
  const byMint: Record<string, Quote> = {};
  feeds(mints).forEach((asset, index) => {
    const row = rows[index];
    if (!row || row.address !== asset.pythAccount || row.owner !== PYTH_RECEIVER_PROGRAM || row.executable || row.slot <= 0 || row.dataB64.length > 2048) return;
    const data = bytes(row.dataB64);
    if (data[40] !== 1) return;
    const price = decodePriceUpdateV2(data);
    if (!price || price.feedId !== asset.pythFeedId) return;
    const result = quote({ source: "pyth", value: price.value, slot: row.slot, observedAt: now, sourceAt: price.publishedAt, stale: false });
    if (!result) return;
    if (mints.includes(asset.mint)) byMint[asset.mint] = result;
    if (asset.mint === WRAPPED_SOL_MINT && mints.includes("SOL")) byMint.SOL = result;
  });
  return byMint;
}

async function oracle(pair: readonly [string, string], mints: string[], signal: AbortSignal, request: typeof fetch) {
  const rpc = new SolanaRpc([...pair], { fetch: request, signal, retries: 0, timeoutMs: DEADLINE_MS, batchSize: 1 });
  const { accounts } = await verified(rpc, feeds(mints).map((asset) => asset.pythAccount), { commitment: "confirmed" });
  return observedPrices(mints, accounts, Date.now());
}

async function optional<T>(enabled: boolean, read: () => Promise<Record<string, T>>): Promise<ReadResult<T>> {
  if (!enabled) return { status: "off", byMint: {} };
  try {
    return { status: "ok", byMint: await read() };
  } catch (error) {
    if (error instanceof LiveDataError && error.code === "RATE_LIMITED") return { status: "limited", byMint: {}, retryAt: error.retryAt ?? Date.now() + 30_000 };
    return { status: error instanceof LiveDataError && error.code === "ENDPOINT_MISMATCH" ? "mismatch" : "unavailable", byMint: {} };
  }
}

/** Abort early during StrictMode mount cleanup. One bounded batch per transport, with independent fallback. */
export async function readPrices(config: PriceConfig, keys: readonly string[], signal: AbortSignal, transport: typeof fetch = fetch): Promise<PriceData> {
  await Promise.resolve();
  signal.throwIfAborted();
  const mints = requestMints(keys);
  const active = activeReads(config, mints);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]);
  const request: typeof fetch = (url, init) => transport(url, {
    ...init, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
  });
  const [server, chain] = await Promise.all([
    optional(active.hosted, () => hosted(normalizeOrigin(config.server)!, mints, request)),
    optional(active.oracle, () => oracle(config.rpcPair!, mints, deadline, request)),
  ]);
  signal.throwIfAborted();
  return { hosted: server, oracle: chain };
}
