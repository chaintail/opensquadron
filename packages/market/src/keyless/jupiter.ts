/**
 * Jupiter price endpoint, read with no key. The endpoint sends CORS headers, so it works from a
 * browser. Prices arrive as JSON numbers; the raw token is read from the text so no price is ever
 * rounded through a float.
 */
import type { Address, Exact, Reading } from "@opensquadron/contracts";
import { decimalFromToken, isPositive } from "./decimal.ts";

export const JUPITER_PRICE_BASE = "https://lite-api.jup.ag/price/v3";
const MAX_IDS = 50;

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface JupiterPriceOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  now?: () => number;
  timeoutMs?: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** USD prices for mints from the Jupiter price endpoint. Mints the endpoint does not price are left out. */
export const fetchJupiterPrices = (mints: readonly Address[], opts: JupiterPriceOptions = {}) => readField(mints, "usdPrice", opts);

/** Percent change over 24 hours from the same endpoint. Mints it gives no change for are left out. */
export const fetchJupiterDayChanges = (mints: readonly Address[], opts: JupiterPriceOptions = {}) => readField(mints, "priceChange24h", opts);

async function readField(
  mints: readonly Address[],
  field: "usdPrice" | "priceChange24h",
  opts: JupiterPriceOptions,
): Promise<Record<Address, Reading<Exact>>> {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const base = opts.baseUrl ?? JUPITER_PRICE_BASE;
  const now = opts.now ?? Date.now;
  const unique = [...new Set(mints)];
  const out: Record<Address, Reading<Exact>> = {};

  for (let i = 0; i < unique.length; i += MAX_IDS) {
    const chunk = unique.slice(i, i + MAX_IDS);
    const url = `${base}?ids=${chunk.join(",")}`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 8000) });
    if (!res.ok) throw new Error(`Jupiter price endpoint answered ${res.status}`);
    const text = await res.text();
    const observedAt = now();
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null) throw new Error("Jupiter price endpoint answered with an unexpected body");
    const record = body as Record<string, unknown>;

    for (const mint of chunk) {
      const entry = record[mint];
      if (typeof entry !== "object" || entry === null) continue;
      const match = new RegExp(`"${escapeRegExp(mint)}"\\s*:\\s*\\{[^{}]*?"${field}"\\s*:\\s*(-?[0-9][0-9.eE+-]*)`).exec(text);
      const value = match?.[1] ? decimalFromToken(match[1]) : null;
      if (value === null || (field === "usdPrice" && !isPositive(value))) continue;
      const blockId = (entry as { blockId?: unknown }).blockId;
      out[mint] = {
        value,
        source: "jupiter",
        observedAt,
        ...(typeof blockId === "number" && Number.isSafeInteger(blockId) ? { slot: blockId } : {}),
        stale: false,
        endpoint: base,
      };
    }
  }
  return out;
}
