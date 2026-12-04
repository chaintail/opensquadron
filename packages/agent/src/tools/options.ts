/**
 * The tools in order (PLAN section 3.7 steps 1 to 4): treasury, CoinGecko prices and pools, evaluation, then
 * the deterministic sizers for each breach. Options come out in rule order, so the first is the rule-order
 * choice. With no CoinGecko reading the result is `advised` with no option: the agent never sizes a trade
 * on another provider's figures.
 */
import type { Address, AssetRef, MarketData } from "@opensquadron/contracts";
import type { AgentRunOption, Policy } from "@opensquadron/contracts/agentic";
import { breaches } from "@opensquadron/policy";
import { compare, normalize } from "@opensquadron/risk";
import { assessTreasury } from "./assess.ts";
import { buildEnv, nextTransactionIndex } from "./env.ts";
import { sizeHedges } from "./hedge.ts";
import { DEFAULT_MAX_AGE_MS, USDC_MINT, namedInputs, readCoinGecko, readTreasury } from "./read.ts";
import { sizeConcentrationSale, sizeRunwaySales, units } from "./rebalance.ts";
import type { HedgeVenues, MarketRead, PolicyExtras, SaleSize, SwapPlanner, ToolsConfig, ToolsResult, TreasuryRead, TreasurySource } from "./types.ts";
import { assetLabel, optionId, summaryLine, usd } from "./words.ts";

export const USDC: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };

export interface SizeOptionsInput {
  policy: Policy;
  treasury: TreasuryRead;
  market: MarketRead;
  /** Builds a swap's vault plan. Without it no swap option is offered. */
  swap?: SwapPlanner;
  /** Perps venues for hedges. Without them no hedge option is offered. */
  hedge?: HedgeVenues;
  config?: ToolsConfig;
  extras?: PolicyExtras;
  now?: number;
}

function resolved(config: ToolsConfig = {}) {
  return {
    quote: config.quote ?? USDC,
    stableAssets: config.stableAssets,
    swapSlippageBps: config.swapSlippageBps ?? 50,
    hedgeSlippageBps: config.hedgeSlippageBps ?? 50,
    hedgeLeverage: normalize(config.hedgeLeverage ?? "2"),
    maxAgeMs: config.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
  };
}

/** Builds the swap plan for a sized sale and checks the plan sells exactly that and buys at least the floor. */
async function swapOption(input: SizeOptionsInput, sale: SaleSize, quote: AssetRef, slippageBps: number): Promise<AgentRunOption | string> {
  const planner = input.swap!;
  const env = buildEnv(input.treasury.snapshot, sale.vaultIndex);
  const plan = await planner({ env, sell: sale.sell, buy: quote, sellAmount: sale.sellAmount, minBuyAmount: sale.minBuyAmount, maxSlippageBps: slippageBps });
  const sellUnits = units(sale.sellAmount, sale.sell.decimals);
  const minBuyUnits = units(sale.minBuyAmount, quote.decimals);
  if (plan.vaultIndex !== sale.vaultIndex) return `the swap route is for vault ${plan.vaultIndex}, not vault ${sale.vaultIndex}`;
  const swaps = plan.actions.filter((a) => a.kind === "swap");
  const action = swaps[0];
  if (swaps.length !== 1 || action === undefined || action.kind !== "swap") return "the swap route does not decode to exactly one swap";
  if (action.sell.mint !== sale.sell.mint || action.buy.mint !== quote.mint) return "the swap route trades other assets than the sized sale";
  if (compare(action.sellAmount, sellUnits) !== 0) return `the swap route sells ${action.sellAmount}, the sized sale is ${sellUnits}`;
  if (compare(action.minBuyAmount, minBuyUnits) < 0) return `the swap route accepts ${action.minBuyAmount} ${assetLabel(quote)}, below the floor of ${minBuyUnits}`;
  const name = assetLabel(sale.sell);
  const what = sale.rule === "runway" ? "raise runway" : `bring ${name} under its single-asset cap`;
  const ruleFigure = sale.effect[sale.rule];
  const after = sale.rule === "runway" ? `runway ${ruleFigure} months` : `${name} at ${ruleFigure}% of NAV`;
  const split = sale.tranches > 1
    ? ` The pool-impact cap of ${input.policy.maxPoolImpactBps} bps binds: tranche 1 of ${sale.tranches} of ${usd(sale.saleUsd)} USD.`
    : "";
  const held = sale.limitedByHolding ? " The whole holding is less than the sale that restores the rule." : "";
  return {
    id: optionId("swap", sale.rule === "runway" ? "runway" : "singleasset", sale.asset),
    summary: summaryLine(
      `Sell ${sellUnits} ${name} (${usd(sale.trancheUsd)} USD, ${sale.poolImpactBps} bps pool impact) for at least ${minBuyUnits} ${assetLabel(quote)} to ${what}: ${after}.${split}${held}`,
    ),
    plan,
    effect: { ...sale.effect, sellAmount: sellUnits, minBuyAmount: minBuyUnits },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "failed";
}

/** Steps 3 and 4: evaluate and size. Pure apart from the planners and venues it is given. */
export async function sizeOptions(input: SizeOptionsInput): Promise<ToolsResult> {
  const config = resolved(input.config);
  const now = input.now ?? Date.now();
  const transactionIndex = nextTransactionIndex(input.treasury.snapshot);
  const inputs = namedInputs(input.treasury, input.market, now, config.maxAgeMs);
  const advised = (reasons: string[], evaluations: ToolsResult["evaluations"] = []): ToolsResult =>
    ({ status: "advised", reasons, inputs, evaluations, options: [], transactionIndex });
  if (input.market.provider !== "coingecko") {
    return advised(input.market.gaps.length > 0 ? input.market.gaps : ["No CoinGecko reading."]);
  }
  const assessed = assessTreasury(input.policy, input.treasury, input.market, {
    now, maxAgeMs: config.maxAgeMs, ...(config.stableAssets ? { stableAssets: config.stableAssets } : {}), ...(input.extras ? { extras: input.extras } : {}),
  });
  if (!assessed.ok) return advised([assessed.reason]);
  const { assessment } = assessed;
  const open = breaches(assessment.evaluations);
  if (open.length === 0) return advised(["Every rule passes."], assessment.evaluations);

  const actions = new Set(input.policy.agent.actions);
  const options: AgentRunOption[] = [];
  const reasons: string[] = [];
  const saleCtx = {
    policy: input.policy, assessment, market: input.market, quote: config.quote,
    slippageBps: config.swapSlippageBps, now, maxAgeMs: config.maxAgeMs,
  };
  const offerSale = async (sale: SaleSize) => {
    try {
      const option = await swapOption(input, sale, config.quote, config.swapSlippageBps);
      if (typeof option === "string") reasons.push(`${sale.rule}: ${option}`);
      else if (!options.some((o) => o.id === option.id)) options.push(option);
    } catch (error) {
      reasons.push(`${sale.rule}: the swap route failed: ${errorText(error)}`);
    }
  };
  for (const e of open) {
    try {
      await sizeBreach(e);
    } catch (error) {
      reasons.push(`${e.rule}: sizing failed: ${errorText(error)}`);
    }
  }
  async function sizeBreach(e: { rule: string }): Promise<void> {
    const [rule, subject] = e.rule.split(":") as [string, string | undefined];
    if (rule === "singleAsset" || rule === "runway") {
      if (!actions.has("swap")) {
        reasons.push(`${e.rule}: the policy does not let the agent propose swaps.`);
        return;
      }
      if (input.swap === undefined) {
        reasons.push(`${e.rule}: no swap route is available.`);
        return;
      }
      if (rule === "singleAsset" && subject !== undefined) {
        const r = sizeConcentrationSale(saleCtx, subject);
        if (r.ok) await offerSale(r.sale);
        else reasons.push(`${e.rule}: ${r.reason}`);
      } else {
        const r = sizeRunwaySales(saleCtx);
        reasons.push(...r.reasons);
        for (const sale of r.sales) await offerSale(sale);
      }
    } else if (rule === "hedgeBand" && subject !== undefined) {
      if (!actions.has("hedge")) {
        reasons.push(`${e.rule}: the policy does not let the agent propose hedges.`);
        return;
      }
      if (input.hedge === undefined || input.hedge.venues.length === 0) {
        reasons.push(`${e.rule}: no perps venue is available.`);
        return;
      }
      const r = await sizeHedges({
        policy: input.policy, assessment, treasury: input.treasury, venues: input.hedge,
        leverage: config.hedgeLeverage, slippageBps: config.hedgeSlippageBps,
      }, subject);
      reasons.push(...r.reasons);
      for (const o of r.options) if (!options.some((x) => x.id === o.id)) options.push(o);
    } else {
      reasons.push(`${e.rule}: the agent has no sizer for this rule and advises the signers.`);
    }
  }
  if (options.length === 0) return advised(reasons, assessment.evaluations);
  return { status: "options", reasons, inputs, evaluations: assessment.evaluations, options, transactionIndex };
}

export interface RunToolsInput extends Omit<SizeOptionsInput, "treasury" | "market"> {
  source: TreasurySource;
  multisig: Address;
  /** The CoinGecko adapter (`createCoinGecko` from `@opensquadron/market`); absent when no key is configured. */
  coingecko: MarketData | undefined;
}

/** Steps 1 to 4 in one call: read the treasury and CoinGecko, then evaluate and size. */
export async function runTools(input: RunToolsInput): Promise<ToolsResult & { treasury: TreasuryRead; market: MarketRead }> {
  const clock = input.now === undefined ? Date.now : () => input.now!;
  const treasury = await readTreasury(input.source, input.multisig, clock);
  const quote = input.config?.quote ?? USDC;
  const held = treasury.balances.filter((b) => b.holder === "vault" && b.amount !== "0").map((b) => b.asset.mint);
  const market = await readCoinGecko(input.coingecko, [...held, quote.mint], held.filter((m) => m !== quote.mint), clock);
  const result = await sizeOptions({ ...input, treasury, market, now: clock() });
  return { ...result, treasury, market };
}
