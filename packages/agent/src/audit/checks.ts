/**
 * Pure intelligence orchestration for the auditor duty: runs `@opensquadron/intel` proposal checks,
 * market checks (swaps and perps), and token security + holder-concentration checks. Safe for browser
 * bundles (no `node:*` imports, no keys, no secret names).
 */
import { FindingSchema } from "@opensquadron/contracts";
import type {
  Address, DecodedAction, Exact, Finding, PoolLiquidity, ProposalView, Reading,
  SquadronSnapshot, UnixMs, ValuedBalance, VerifiedRead,
} from "@opensquadron/contracts";
import {
  checkMarket, checkProposal, checkToken, extractTokenMints, inspectProposalTokens,
} from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { calculateNav, compare, divide, multiply, sum, valueBalance } from "@opensquadron/risk";
import { DEFAULT_MAX_AGE_MS, USDC_MINT, WRAPPED_SOL_MINT } from "../tools/index.ts";
import type { AuditIntelligenceInput } from "./types.ts";

/**
 * Verified perp reference keys matching the keyless asset table (kept here so the browser-safe
 * audit module does not load server market adapters).
 */
const PERP_REFERENCE_MINTS: Readonly<Record<string, Address | "SOL">> = {
  SOL: "SOL",
  USDC: USDC_MINT,
  BTC: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
  ETH: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
};

type TransferAction = Extract<DecodedAction, { kind: "transfer" }>;
type SwapAction = Extract<DecodedAction, { kind: "swap" }>;
type PerpAction = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;

/** Strips paths and query strings from RPC endpoints so credentials never enter findings or records. */
export function publicOrigin(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return "invalid-endpoint";
  }
}

/** Returns a copy of `VerifiedRead` whose endpoints carry origin only. */
export function publicRead(read: VerifiedRead): VerifiedRead {
  return {
    ...read,
    endpoints: [publicOrigin(read.endpoints[0]), publicOrigin(read.endpoints[1])],
    accounts: read.accounts.map((a) => ({ ...a })),
  };
}

/**
 * Exact share of vault NAV spent by outgoing transfer actions in a proposal, rounded up to four
 * decimal places via `@opensquadron/risk`. Returns undefined when a payment or NAV lacks valuation.
 */
export function computeTreasuryShare(
  actions: readonly DecodedAction[],
  balances: readonly ValuedBalance[] | undefined,
  snapshot: SquadronSnapshot,
  now: UnixMs,
): Reading<Exact> | undefined {
  const payments = actions.filter((a): a is TransferAction => a.kind === "transfer");
  if (payments.length === 0) {
    return { value: "0", source: "chain", observedAt: now, slot: snapshot.slot, stale: false };
  }
  if (!balances || balances.length === 0) return undefined;

  const prices = new Map<string, Reading<Exact>>();
  for (const b of balances) {
    if (b.price && !prices.has(b.asset.mint)) prices.set(b.asset.mint, b.price);
  }

  const priced: Reading<Exact>[] = [];
  const outflows: Exact[] = [];
  for (const payment of payments) {
    const price = prices.get(payment.asset.mint);
    if (!price || compare(price.value, "0") <= 0) return undefined;
    priced.push(price);
    outflows.push(multiply(payment.amount, price.value));
  }

  let nav: Exact;
  try {
    nav = calculateNav(balances.map(valueBalance));
  } catch {
    return undefined;
  }
  if (compare(nav, "0") <= 0) return undefined;

  const share = divide(multiply(sum(outflows), "100"), nav, { places: 4, rounding: "ceil" });
  const oldest = priced.reduce(
    (acc, reading) => Math.min(acc, reading.sourceAt === undefined ? reading.observedAt : Math.min(reading.observedAt, reading.sourceAt)),
    now,
  );
  return {
    value: share,
    source: "chain",
    observedAt: oldest,
    slot: snapshot.slot,
    stale: priced.some((p) => p.stale),
  };
}

/** Maps a perp market label (for example `SOL-PERP` or `BTC-USD`) to its reference mint key. */
export function perpReferenceKey(market: string): Address | "SOL" | undefined {
  const base = market.toUpperCase().replace(/[-_/ ]?(PERP|USDC|USD)$/, "");
  return Object.hasOwn(PERP_REFERENCE_MINTS, base) ? PERP_REFERENCE_MINTS[base] : undefined;
}

async function attempt<T>(load: () => Promise<T>): Promise<T | undefined> {
  try {
    return await load();
  } catch {
    return undefined;
  }
}

/**
 * Runs the full `@opensquadron/intel` suite on one decoded proposal:
 * 1. All nine proposal/transaction checks (`checkProposal`).
 * 2. Market checks (`checkMarket`) for any swap or perp action.
 * 3. Token security and holder-concentration checks (`inspectProposalTokens` / `checkToken`) for
 *    every SPL / Token-2022 mint referenced by the proposal's actions.
 */
export async function runAuditIntelligence(input: AuditIntelligenceInput): Promise<Finding[]> {
  const { proposal, snapshot, now } = input;
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const scope = input.scope ?? "innerAsVault";
  const read = publicRead(proposal.read);
  const view: ProposalView = { ...proposal, read };

  const sources: Reading<string>[] = [
    {
      value: `proposal ${proposal.index} is ${proposal.status}`,
      source: "chain",
      observedAt: now,
      slot: snapshot.slot,
      stale: false,
      endpoint: read.endpoints[0],
    },
    {
      value: `squadron snapshot at slot ${snapshot.slot}`,
      source: "chain",
      observedAt: now,
      slot: snapshot.slot,
      stale: false,
      endpoint: read.endpoints[0],
    },
  ];

  const share = computeTreasuryShare(proposal.actions, input.balances, snapshot, now);
  const findings: Finding[] = [
    ...(input.extraFindings ?? []),
    ...checkProposal({
      proposal: view,
      snapshot,
      ...(input.history ? { history: input.history } : {}),
      ...(share ? { treasurySharePct: share } : {}),
      ...(input.treasuryShareThresholdPct !== undefined
        ? { treasuryShareThresholdPct: input.treasuryShareThresholdPct }
        : {}),
      sources,
      now,
      maxAgeMs,
      scope,
    }),
  ];

  const toleranceBps = input.toleranceBps ?? input.policy?.maxExecutionDiscountBps;
  const maxPoolImpactBps = input.maxPoolImpactBps ?? input.policy?.maxPoolImpactBps;
  const maxProviderSpreadBps = input.maxProviderSpreadBps ?? input.policy?.maxProviderSpreadBps;

  // 2. Market checks (swaps and perp orders).
  const swaps = proposal.actions.filter((a): a is SwapAction => a.kind === "swap");
  const perps = proposal.actions.filter((a): a is PerpAction => a.kind === "perp.open" || a.kind === "perp.close");
  if (swaps.length > 0 || perps.length > 0) {
    const wanted = new Set<Address | "SOL">();
    for (const s of swaps) {
      wanted.add(s.sell.mint);
      wanted.add(s.buy.mint);
    }
    const references = new Map<string, Address | "SOL">();
    for (const p of perps) {
      const key = perpReferenceKey(p.market);
      if (key) {
        references.set(p.market, key);
        wanted.add(key);
      }
    }
    const prices: Record<string, PriceReading> = input.market
      ? (await attempt(() => input.market!.prices([...wanted]))) ?? {}
      : {};
    const perpReferences: Record<string, PriceReading> = {};
    for (const [market, key] of references) {
      const reading = prices[key];
      if (reading) perpReferences[market] = reading;
    }
    const pools: PoolLiquidity[] = [];
    if (input.market) {
      const sold = [...new Set(swaps.map((s) => (s.sell.mint === "SOL" ? WRAPPED_SOL_MINT : s.sell.mint)))];
      for (const mint of sold) {
        pools.push(...((await attempt(() => input.market!.pools(mint))) ?? []));
      }
    }
    findings.push(...checkMarket({
      actions: proposal.actions,
      prices,
      perpReferences,
      pools,
      now,
      maxAgeMs,
      ...(toleranceBps !== undefined ? { toleranceBps } : {}),
      ...(maxPoolImpactBps !== undefined ? { maxPoolImpactBps } : {}),
      ...(maxProviderSpreadBps !== undefined ? { maxProviderSpreadBps } : {}),
    }));
  }

  // 3. Token security and holder-concentration checks for every referenced SPL / Token-2022 mint.
  const mints = extractTokenMints(proposal.actions);
  if (mints.length > 0) {
    if (input.tokenInputs) {
      for (const mint of mints) {
        const pre = input.tokenInputs[mint];
        if (pre) {
          findings.push(...checkToken(pre, { ...input.tokenCheckOptions, now, maxAgeMs }));
        } else if (input.rpc) {
          findings.push(...await inspectProposalTokens(
            [{ kind: "transfer", asset: { mint, decimals: 0 }, from: snapshot.multisig, to: snapshot.multisig, amount: "0" }],
            {
              rpc: input.rpc,
              ...(input.coingecko ? { coingecko: input.coingecko } : {}),
              ...(input.coingeckoGate !== undefined ? { coingeckoGate: input.coingeckoGate } : {}),
              ...(input.cmc ? { cmc: input.cmc } : {}),
              ...(input.includePoolDetail !== undefined ? { includePoolDetail: input.includePoolDetail } : {}),
              ...input.tokenCheckOptions,
              maxAgeMs,
              now: () => now,
            },
          ));
        } else {
          findings.push(...checkToken({ mint }, { ...input.tokenCheckOptions, now, maxAgeMs }));
        }
      }
    } else if (input.rpc) {
      findings.push(...await inspectProposalTokens(proposal.actions, {
        rpc: input.rpc,
        ...(input.coingecko ? { coingecko: input.coingecko } : {}),
        ...(input.coingeckoGate !== undefined ? { coingeckoGate: input.coingeckoGate } : {}),
        ...(input.cmc ? { cmc: input.cmc } : {}),
        ...(input.includePoolDetail !== undefined ? { includePoolDetail: input.includePoolDetail } : {}),
        ...input.tokenCheckOptions,
        maxAgeMs,
        now: () => now,
      }));
    } else {
      for (const mint of mints) {
        findings.push(...checkToken({ mint }, { ...input.tokenCheckOptions, now, maxAgeMs }));
      }
    }
  }

  return findings.map((f) => FindingSchema.parse(f));
}
