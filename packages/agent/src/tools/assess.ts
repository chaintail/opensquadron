/**
 * Tool 3 (PLAN section 3.7 step 3): value the treasury at CoinGecko prices and evaluate the policy.
 *
 * Holdings are grouped by asset key: the symbol for a mint the keyless table verifies (native and wrapped SOL
 * are both `SOL`), otherwise the mint itself, so a display symbol never merges an unknown token into a known one.
 */
import type { Address, Exact, PerpPosition, ValuedBalance } from "@opensquadron/contracts";
import type { Policy, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { DEFAULT_STABLE_ASSETS, evaluate } from "@opensquadron/policy";
import type { PolicyInputs } from "@opensquadron/policy";
import { add, calculateTreasuryValuation, checkedTreasuryTime, compare, divide, multiply, sum } from "@opensquadron/risk";
import { WORK_PLACES } from "./exact.ts";
import { DEFAULT_MAX_AGE_MS, USDC_MINT, WRAPPED_SOL_MINT, usable } from "./read.ts";
import type { MarketRead, PolicyExtras, TreasuryRead } from "./types.ts";

/**
 * Mints whose symbol the tools trust, the same set the keyless readers of `@opensquadron/market` verify.
 * Kept here so the browser-safe tools do not load the market package's server adapters.
 */
export const VERIFIED_ASSETS: Readonly<Record<string, string>> = {
  SOL: "SOL",
  [WRAPPED_SOL_MINT]: "SOL",
  [USDC_MINT]: "USDC",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "BTC",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "ETH",
};

/** The key a holding is grouped and named by. */
export function assetKey(mint: Address | "SOL"): string {
  return Object.hasOwn(VERIFIED_ASSETS, mint) ? VERIFIED_ASSETS[mint]! : mint;
}

export interface Assessment {
  /** Vault holdings with a CoinGecko price and a value, zero amounts left out. */
  balances: ValuedBalance[];
  positions: PerpPosition[];
  navUsd: Exact;
  heldAtVenuesUsd: Exact;
  /** Vault value by asset key. */
  valueByAsset: Record<string, Exact>;
  stableAssets: string[];
  risk: PolicyInputs["risk"];
  evaluations: PolicyEvaluation[];
}

export type AssessResult = { ok: true; assessment: Assessment } | { ok: false; reason: string };

const precision = { places: WORK_PLACES, rounding: "halfEven" } as const;

/**
 * Values every nonzero vault holding at its CoinGecko reading and evaluates `policy`. Refuses, with the
 * reason, when a holding has no fresh CoinGecko price: a treasury valued in part is not evaluated.
 */
export function assessTreasury(
  policy: Policy,
  treasury: TreasuryRead,
  market: MarketRead,
  options: { now: number; maxAgeMs: number; stableAssets?: readonly string[]; extras?: PolicyExtras },
): AssessResult {
  if (market.provider !== "coingecko") return { ok: false, reason: "No CoinGecko reading: the treasury is not valued." };
  const { snapshot } = treasury;
  const maxAgeMs = Math.min(options.maxAgeMs, DEFAULT_MAX_AGE_MS);
  try {
    checkedTreasuryTime(treasury, options.now, maxAgeMs);
    for (const idle of treasury.idleEquity ?? []) checkedTreasuryTime(idle, options.now, maxAgeMs);
    checkedTreasuryTime(market, options.now, maxAgeMs);
  } catch { return { ok: false, reason: "The treasury or price observation has expired." }; }
  const priced: ValuedBalance[] = [];
  const betaMap: Record<string, { asset: string; beta: Exact }> = {};
  const missing: string[] = [];
  for (const row of treasury.balances) {
    if (row.holder !== "vault") continue;
    if (!snapshot.vaults.some((v) => v.index === row.vaultIndex && v.address === row.owner)) {
      return { ok: false, reason: `A holding of ${row.asset.mint} is not in a vault of this squadron.` };
    }
    if (row.amount === "0") continue;
    const price = market.prices[row.asset.mint];
    if (!usable(price, options.now, options.maxAgeMs)) {
      missing.push(assetKey(row.asset.mint));
      continue;
    }
    priced.push({ ...row, price });
    const key = assetKey(row.asset.mint);
    if (key !== row.asset.mint) betaMap[row.asset.mint] = { asset: key, beta: "1" };
  }
  if (missing.length > 0) return { ok: false, reason: `No fresh CoinGecko price for ${[...new Set(missing)].join(", ")}.` };
  let valuation;
  try { valuation = calculateTreasuryValuation(snapshot, priced, treasury.positions, options.now, betaMap, precision, treasury.idleEquity); }
  catch { return { ok: false, reason: "Vault balances or settled venue equity could not be verified." }; }
  const { balances: valued, navUsd, heldAtVenuesUsd, exposure } = valuation;
  if (compare(navUsd, "0") <= 0) return { ok: false, reason: "Treasury equity is not positive." };

  const valueByAsset: Record<string, Exact> = {};
  for (const b of valued) {
    const key = assetKey(b.asset.mint);
    valueByAsset[key] = add(valueByAsset[key] ?? "0", b.valueUsd!);
  }
  const stableAssets = [...(options.stableAssets ?? DEFAULT_STABLE_ASSETS)];
  const stable = new Set(stableAssets);
  const liquidReservesUsd = sum(Object.entries(valueByAsset).filter(([k]) => stable.has(k)).map(([, v]) => v));
  const concentration = Object.entries(valueByAsset)
    .map(([asset, value]) => ({ asset, value, sharePct: divide(multiply(value, "100"), navUsd, precision) }))
    .sort((a, b) => compare(b.value, a.value) || (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
    .map(({ asset, sharePct }) => ({ asset, sharePct }));
  const leverage = divide(sum(exposure.map((e) => e.grossUsd)), navUsd, precision);
  const risk: PolicyInputs["risk"] = { liquidReservesUsd, exposure, concentration, leverage };
  const evaluations = evaluate(policy, { snapshot, risk, stableAssets, ...(options.extras ?? {}) });
  return {
    ok: true,
    assessment: { balances: valued, positions: treasury.positions, navUsd, heldAtVenuesUsd, valueByAsset, stableAssets, risk, evaluations },
  };
}
