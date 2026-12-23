/**
 * Keyless prices: the Jupiter price endpoint first, the venue oracle (Pyth on chain) for what it
 * does not return or when it is unreachable. No key is needed for either.
 */
import type { Address, Exact, MarketData, Reading } from "@opensquadron/contracts";
import { keylessAsset, KEYLESS_ASSETS } from "./assets.ts";
import { fetchJupiterDayChanges, fetchJupiterPrices, type JupiterPriceOptions } from "./jupiter.ts";
import { readPythPrices, type AccountReader, type PythReadOptions } from "./pyth.ts";

export interface KeylessOptions {
  jupiter?: JupiterPriceOptions;
  /** When given, the on-chain oracle fills what Jupiter does not return. */
  accounts?: AccountReader;
  pyth?: PythReadOptions;
}

export type KeylessMarket = Pick<MarketData, "id" | "prices">;

/**
 * Prices for the given keys (a mint, or SOL, USDC, BTC, ETH by symbol). The result is keyed by the
 * key the caller passed. A key nobody prices is absent. Throws when nothing could be read at all.
 */
export async function keylessPrices(
  keys: readonly (Address | "SOL")[],
  opts: KeylessOptions = {},
): Promise<Record<string, Reading<Exact>>> {
  const out: Record<string, Reading<Exact>> = {};
  const jupiterMint = (key: string): string => keylessAsset(key)?.mint ?? key;
  let jupiterError: unknown;

  const wanted = [...new Set(keys)];
  try {
    const got = await fetchJupiterPrices(wanted.map(jupiterMint), opts.jupiter);
    for (const key of wanted) {
      const reading = got[jupiterMint(key)];
      if (reading) out[key] = reading;
    }
  } catch (e) {
    jupiterError = e;
  }

  const missing = wanted.filter((k) => !(k in out) && keylessAsset(k));
  if (missing.length > 0 && opts.accounts) {
    try {
      const assets = missing.flatMap((k) => {
        const a = keylessAsset(k);
        return a ? [a] : [];
      });
      const got = await readPythPrices(assets, opts.accounts, opts.pyth);
      for (const key of missing) {
        const a = keylessAsset(key);
        const reading = a ? got[a.symbol] : undefined;
        if (reading) out[key] = reading;
      }
    } catch (e) {
      if (jupiterError !== undefined) {
        throw new Error(`No keyless price source answered: ${String(jupiterError)}; ${String(e)}`);
      }
    }
  }

  if (Object.keys(out).length === 0 && jupiterError !== undefined) throw jupiterError;
  return out;
}

/** Percent change over 24 hours for the given keys, from Jupiter. A key it gives no change for is absent. */
export async function keylessDayChanges(
  keys: readonly (Address | "SOL")[],
  opts: KeylessOptions = {},
): Promise<Record<string, Reading<Exact>>> {
  const mintOf = (key: string): string => keylessAsset(key)?.mint ?? key;
  const got = await fetchJupiterDayChanges(keys.map(mintOf), opts.jupiter);
  return Object.fromEntries(keys.flatMap((key) => (got[mintOf(key)] ? [[key, got[mintOf(key)]!]] : [])));
}

/** The four assets every squadron valuation needs. */
export const KEYLESS_CORE_KEYS: readonly string[] = KEYLESS_ASSETS.map((a) => a.symbol);

export function createKeylessMarket(opts: KeylessOptions = {}): KeylessMarket {
  return { id: "keyless", prices: (mints) => keylessPrices(mints, opts) };
}
