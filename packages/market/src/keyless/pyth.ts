/**
 * Pyth price accounts read from chain: the venue oracles. The reader is injected, so this runs in a
 * browser on any public RPC and needs no key. A reading older than `maxAgeMs` is returned marked stale.
 */
import type { Address, Exact, Reading } from "@opensquadron/contracts";
import { KEYLESS_ASSETS, type KeylessAsset } from "./assets.ts";
import { decimalFromScaled, isPositive } from "./decimal.ts";

export const PYTH_RECEIVER_PROGRAM: Address = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const PYTH_MAX_AGE_MS = 60_000;

/** Reads accounts in one call; a missing account is null. `endpoint` names where the read came from. */
export interface AccountReader {
  read(addresses: readonly Address[]): Promise<{ slot: number; accounts: (Uint8Array | null)[]; endpoint: string }>;
}

export interface PythPrice {
  feedId: string;
  /** Plain decimal USD price. */
  value: Exact;
  /** Publish time in unix milliseconds. */
  publishedAt: number;
}

const DISCRIMINATOR = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

/** Decodes a PriceUpdateV2 account. Returns null when the bytes are not one or the price is not positive. */
export function decodePriceUpdateV2(data: Uint8Array): PythPrice | null {
  if (data.length < 42) return null;
  for (let i = 0; i < 8; i++) if (data[i] !== DISCRIMINATOR[i]) return null;
  // 8 discriminator + 32 write authority, then the verification level: Partial carries one more byte.
  const tag = data[40];
  const feedAt = tag === 1 ? 41 : tag === 0 ? 42 : -1;
  if (feedAt < 0 || data.length < feedAt + 32 + 8 + 8 + 4 + 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let feedId = "";
  for (let i = 0; i < 32; i++) feedId += (data[feedAt + i] ?? 0).toString(16).padStart(2, "0");
  const price = view.getBigInt64(feedAt + 32, true);
  const exponent = view.getInt32(feedAt + 48, true);
  const publishTime = view.getBigInt64(feedAt + 52, true);
  if (exponent < -30 || exponent > 30) return null;
  const value = decimalFromScaled(price, exponent);
  if (!isPositive(value)) return null;
  return { feedId, value, publishedAt: Number(publishTime) * 1000 };
}

export interface PythReadOptions {
  now?: () => number;
  maxAgeMs?: number;
}

/** Prices for known assets from their on-chain Pyth accounts. Keyed by `asset.symbol`. */
export async function readPythPrices(
  assets: readonly KeylessAsset[],
  reader: AccountReader,
  opts: PythReadOptions = {},
): Promise<Record<string, Reading<Exact>>> {
  const now = opts.now ?? Date.now;
  const maxAge = opts.maxAgeMs ?? PYTH_MAX_AGE_MS;
  const list = assets.length > 0 ? assets : KEYLESS_ASSETS;
  const { slot, accounts, endpoint } = await reader.read(list.map((a) => a.pythAccount));
  const observedAt = now();
  const out: Record<string, Reading<Exact>> = {};
  list.forEach((asset, i) => {
    const data = accounts[i];
    if (!data) return;
    const decoded = decodePriceUpdateV2(data);
    if (!decoded || decoded.feedId !== asset.pythFeedId) return;
    out[asset.symbol] = {
      value: decoded.value,
      source: "pyth",
      observedAt,
      sourceAt: decoded.publishedAt,
      slot,
      stale: observedAt - decoded.publishedAt > maxAge,
      endpoint: `${endpoint}#${asset.pythAccount}`,
    };
  });
  return out;
}

/** An account reader over a JSON-RPC endpoint (`getMultipleAccounts`), usable from a browser. */
export function jsonRpcAccountReader(
  url: string,
  doFetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> =
    (u, init) => fetch(u, init),
): AccountReader {
  return {
    async read(addresses) {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getMultipleAccounts",
          params: [addresses, { encoding: "base64", commitment: "confirmed" }],
        }),
      });
      if (!res.ok) throw new Error(`RPC answered ${res.status}`);
      const body = (await res.json()) as {
        result?: { context: { slot: number }; value: ({ data: [string, string] } | null)[] };
        error?: { message?: string };
      };
      if (!body.result) throw new Error(`RPC error: ${body.error?.message ?? "no result"}`);
      const accounts = body.result.value.map((v) => {
        if (!v) return null;
        const bin = atob(v.data[0]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      });
      return { slot: body.result.context.slot, accounts, endpoint: url };
    },
  };
}
