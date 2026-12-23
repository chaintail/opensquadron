/**
 * Price checks are advisory. Keep them out of balance valuation and transaction construction.
 * One asset means one exact mint. A symbol or a venue market name never joins two prices.
 */
import type { AssetRef, Exact, Reading, Source, ValuedBalance } from "@opensquadron/contracts";
import { SOURCES } from "@opensquadron/contracts";
import { readingAge, shortKey } from "@opensquadron/ui-web";
import { isAddress } from "../../app/address.ts";
import { verifiedSymbol, WRAPPED_SOL_MINT } from "../live/tokens.ts";

export type Quote = Reading<Exact>;
export type ByMint<T> = Readonly<Record<string, T | undefined>>;
export const DEFAULT_GAP_BPS = 100;
export const MAX_MINTS = 50;
export const NAMES: Record<Source, string> = {
  cmc: "CoinMarketCap", coingecko: "CoinGecko", pyth: "Pyth", chain: "On-chain",
  jupiter: "Jupiter", dexscreener: "DexScreener", percolator: "Percolator", phoenix: "Phoenix",
};

export function assetName(asset: Pick<AssetRef, "mint" | "decimals">): string {
  const known = verifiedSymbol(asset.mint, asset.decimals);
  return known ? asset.mint === WRAPPED_SOL_MINT ? "WSOL" : known : shortKey(asset.mint);
}

export function priceKey(key: string): boolean {
  return key === "SOL" || (isAddress(key) && key !== "11111111111111111111111111111111");
}

export function millis(q: Pick<Quote, "sourceAt" | "observedAt">): number {
  return Math.min(q.observedAt, q.sourceAt ?? q.observedAt);
}

/** Quote age policy for valuation and market displays. Trading can require a shorter window. */
export const PRICE_FRESH_MS: Readonly<Record<Source, number>> = Object.freeze({
  cmc: 120_000, coingecko: 120_000, dexscreener: 120_000,
  chain: 60_000, pyth: 60_000, jupiter: 60_000, percolator: 60_000, phoenix: 60_000,
});

type QuoteTime = Pick<Quote, "source" | "sourceAt" | "observedAt" | "stale">;

export function priceAge(q: QuoteTime, now: number, maxAgeMs = Number.POSITIVE_INFINITY) {
  const ttl = PRICE_FRESH_MS[q.source];
  const limit = Number.isSafeInteger(ttl) && !Number.isNaN(maxAgeMs) ? Math.min(ttl, maxAgeMs) : -1;
  return readingAge(q, now, limit);
}

export function outdated(q: QuoteTime, now: number, maxAgeMs?: number): boolean {
  return priceAge(q, now, maxAgeMs).old;
}

/** A summary has space for one chip. Show a bad clock, a marked stale quote, then the first expiry. */
export function comparePriceExpiry(a: QuoteTime, b: QuoteTime, now?: number): number {
  if (now !== undefined) {
    const invalid = Number(priceAge(b, now).invalid) - Number(priceAge(a, now).invalid);
    if (invalid) return invalid;
  }
  if (a.stale !== b.stale) return a.stale ? -1 : 1;
  return millis(a) + PRICE_FRESH_MS[a.source] - (millis(b) + PRICE_FRESH_MS[b.source]);
}

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const integer = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const timestamp = (value: unknown): value is number => integer(value) && value > 0 && value <= 8_640_000_000_000_000;
const knownSource = (x: unknown): x is Source => typeof x === "string" && SOURCES.some((source) => source === x);
export function positive(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^(0|[1-9]\d*)(?:\.\d+)?$/.test(value) && /[1-9]/.test(value);
}

/** Only price data crosses this boundary. Endpoints can contain credentials, request IDs, or mints. */
export function quote(input: unknown): Quote | null {
  if (!object(input)) return null;
  const { source, value, observedAt, sourceAt, stale, slot } = input;
  if (!knownSource(source) || !positive(value) || typeof stale !== "boolean" || !timestamp(observedAt)
      || (sourceAt !== undefined && !timestamp(sourceAt)) || (slot !== undefined && !integer(slot))) return null;
  return { value, source, observedAt, stale, ...(sourceAt !== undefined ? { sourceAt } : {}), ...(slot !== undefined ? { slot } : {}) };
}

export interface Composite {
  reference: Quote | null;
  readings: Quote[];
  limitBps: number;
  invalid: boolean;
}

/** The server's mark may be older than the quotes on this device. Recompute from the readings. */
export function parseComposite(input: unknown): Composite {
  const invalid: Composite = { reference: null, readings: [], limitBps: DEFAULT_GAP_BPS, invalid: true };
  if (!object(input) || !Array.isArray(input.readings) || input.readings.length > SOURCES.length || !object(input.disagreement)) return invalid;
  const { limitBps } = input.disagreement;
  const rows = input.readings.map(quote);
  const readings = rows.filter((q): q is Quote => !!q);
  const root = quote(input);
  const reference = root && readings.find((q) => q.source === root.source && q.value === root.value && q.observedAt === root.observedAt
    && q.sourceAt === root.sourceAt && q.stale === root.stale && q.slot === root.slot);
  return {
    reference: reference ?? null, readings,
    limitBps: integer(limitBps) ? Math.min(DEFAULT_GAP_BPS, limitBps) : DEFAULT_GAP_BPS,
    invalid: !reference || !integer(limitBps) || readings.length !== rows.length || new Set(readings.map((q) => q.source)).size !== readings.length,
  };
}

export type PriceStatus = "missing" | "stale" | "single" | "gap" | "compared";
export interface PriceCheck {
  mint: string;
  status: PriceStatus;
  /** The reference behind the comparison. A fallback here never updates a portfolio or order. */
  reference: Quote | null;
  referenceIsFallback: boolean;
  /** At most one row per actual source. An old source stays visible but cannot narrow the range. */
  readings: Quote[];
  fresh: Quote[];
  low: Quote | null;
  high: Quote | null;
  /** The high-low difference as a share of the reference. Rounded up, capped only at MAX_SAFE_INTEGER. */
  bps: number | null;
  limitBps: number;
  invalid: boolean;
  /** A Pyth reading from the device's checked account pair, or null. */
  oracle: Quote | null;
}

function scaled(value: string, scale: number): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

function range(readings: Quote[], reference: Quote | null) {
  if (!reference || readings.length < 2) return { low: null, high: null, bps: null };
  const scale = Math.max(...readings.map((q) => q.value.split(".")[1]?.length ?? 0));
  const base = scaled(reference.value, scale);
  let low = readings[0]!;
  let high = low;
  for (const row of readings) {
    if (scaled(row.value, scale) < scaled(low.value, scale)) low = row;
    if (scaled(row.value, scale) > scaled(high.value, scale)) high = row;
  }
  const delta = scaled(high.value, scale) - scaled(low.value, scale);
  const bps = (delta * 10_000n + base - 1n) / base;
  return { low, high, bps: bps > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bps) };
}

export function basisPoints(bps: number): string {
  if (bps === Number.MAX_SAFE_INTEGER) return "≥90,071,992,547,409%";
  const percent = Math.floor(bps / 100).toLocaleString("en-US");
  const decimals = (bps % 100).toString().padStart(2, "0").replace(/0+$/, "");
  return `${percent}${decimals ? "." + decimals : ""}%`;
}

export interface PriceInputs {
  primary?: unknown;
  observed?: readonly Quote[] | undefined;
  composite?: Composite | undefined;
  oracle?: Quote | undefined;
  maxAgeMs?: number | undefined;
}

export function comparePrice(mint: string, inputs: PriceInputs, now: number): PriceCheck {
  const { primary, observed, oracle, maxAgeMs } = inputs;
  const embedded = object(primary) && "readings" in primary ? parseComposite(primary) : undefined;
  const composite = inputs.composite ?? embedded;
  const direct = quote(primary);
  const onChain = quote(oracle);
  const limitBps = composite?.limitBps ?? DEFAULT_GAP_BPS;
  const bySource = new Map<Source, Quote>();
  let invalid = !!composite?.invalid || (primary !== undefined && !direct);
  for (const candidate of [direct, ...(composite?.readings ?? []), ...(observed ?? []), onChain]) {
    if (!candidate) continue;
    const reading = quote(candidate);
    if (!reading) { invalid = true; continue; }
    reading.stale = outdated(reading, now, maxAgeMs);
    const prior = bySource.get(reading.source);
    // A direct, current price is the quote the reader is actually relying on. Retain it.
    // A verified Pyth account takes precedence over a reported Pyth quote if both are fresh.
    if (!prior || (prior.stale && !reading.stale)
        || (prior.stale === reading.stale && (candidate === onChain || (reading.source !== direct?.source && millis(reading) > millis(prior))))) {
      bySource.set(reading.source, reading);
    }
  }
  const readings = [...bySource.values()];
  const fresh = readings.filter((q) => !q.stale);
  const first = direct && !outdated(direct, now, maxAgeMs) ? bySource.get(direct.source) : null;
  const preferred = composite?.reference && bySource.get(composite.reference.source);
  const reference = first ?? (preferred && !preferred.stale ? preferred : fresh[0] ?? null);
  const spread = range(fresh, reference);
  const status = !readings.length ? "missing" : !fresh.length ? "stale" : spread.bps === null ? "single"
    : spread.bps > limitBps ? "gap" : "compared";
  const pyth = bySource.get("pyth");
  return {
    mint, status, reference, referenceIsFallback: !!reference && !first, readings, fresh, limitBps, invalid, ...spread,
    oracle: onChain && pyth && pyth.value === onChain.value && pyth.slot === onChain.slot && pyth.observedAt === onChain.observedAt ? pyth : null,
  };
}

/** Group by exact mint and source, retaining the latest reading where vaults repeat an asset. */
export function balanceReadings(balances: readonly ValuedBalance[]): ByMint<Quote[]> {
  const result: Record<string, Quote[]> = Object.create(null);
  for (const { asset, price } of balances) {
    if (!price || !priceKey(asset.mint)) continue;
    const rows = result[asset.mint] ??= [];
    const i = rows.findIndex((q) => q.source === price.source);
    if (i < 0) rows.push(price);
    else if (millis(price) > millis(rows[i]!)) rows[i] = price;
  }
  return result;
}
