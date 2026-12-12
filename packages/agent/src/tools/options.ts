/**
 * The tools in order (PLAN section 3.7 steps 1 to 4): treasury, CoinGecko prices and pools, evaluation, then
 * the deterministic sizers for each breach. Options come out in rule order, so the first is the rule-order
 * choice. With no CoinGecko reading the result is `advised` with no option: the agent never sizes a trade
 * on another provider's figures.
 */
import type { Address, AssetRef, Exact, MarketData, SquadronSnapshot } from "@opensquadron/contracts";
import type { AgentRunOption, Policy, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { breaches, evaluate } from "@opensquadron/policy";
import type { PolicyInputs } from "@opensquadron/policy";
import { add, compare, divide, multiply, normalize, subtract, sum } from "@opensquadron/risk";
import { assessTreasury } from "./assess.ts";
import { buildEnv, nextTransactionIndex } from "./env.ts";
import { WORK_PLACES, min } from "./exact.ts";
import { sizeHedges } from "./hedge.ts";
import { DEFAULT_MAX_AGE_MS, USDC_MINT, namedInputs, readCoinGecko, readTreasury } from "./read.ts";
import { sizeConcentrationSale, sizeRunwaySales, units } from "./rebalance.ts";
import type {
  HedgeVenues, MarketRead, PolicyExtras, RefusedOption, SaleSize, SwapPlanner, ToolsConfig, ToolsResult,
  TreasuryRead, TreasurySource,
} from "./types.ts";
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
  /** Live completion time for async pricing and planning. */
  clock?: () => number;
}

function resolved(config: ToolsConfig = {}) {
  return {
    quote: config.quote ?? USDC,
    stableAssets: config.stableAssets,
    swapSlippageBps: config.swapSlippageBps ?? 50,
    hedgeSlippageBps: config.hedgeSlippageBps ?? 50,
    hedgeLeverage: normalize(config.hedgeLeverage ?? "2"),
    maxAgeMs: Math.min(config.maxAgeMs ?? DEFAULT_MAX_AGE_MS, DEFAULT_MAX_AGE_MS),
  };
}

export interface OptionPolicyContext {
  snapshot: SquadronSnapshot;
  risk: PolicyInputs["risk"];
  stableAssets?: readonly string[];
  executionDiscountBps?: Exact;
  poolImpact?: { asset: string; bps: Exact };
  postLeverage?: Exact;
  providerSpreadBps?: Exact;
}

export type OptionPolicyCheck =
  | { ok: true; evaluations: PolicyEvaluation[] }
  | { ok: false; reason: string; evaluations: PolicyEvaluation[] };

/** Discount of a swap's floor proceeds (`minBuyUnits * quotePriceUsd`) against mark value sold, in bps rounded up. */
export function swapExecutionDiscountBps(markSoldUsd: Exact, minBuyUnits: Exact, quotePriceUsd: Exact): Exact {
  if (compare(markSoldUsd, "0") <= 0) return "10000";
  const floorUsd = multiply(minBuyUnits, quotePriceUsd);
  if (compare(floorUsd, markSoldUsd) >= 0) return "0";
  return divide(multiply(subtract(markSoldUsd, floorUsd), "10000"), markSoldUsd, { places: 4, rounding: "ceil" });
}

function optionActionKind(optionIdText: string): "swap" | "hedge" | null {
  if (optionIdText.startsWith("swap.")) return "swap";
  if (optionIdText.startsWith("hedge.")) return "hedge";
  return null;
}

/**
 * Evaluates a candidate option against every option-scoped limit carried by the signed `policy`
 * (`allowedPrograms`, `maxExecutionDiscountBps`, `maxPoolImpactBps`, `maxProviderSpreadBps`, `maxLeverage`,
 * and `agent.actions`). Returns a refusal with the breached evaluations before any proposal is drafted.
 */
export function evaluateOptionPolicy(
  policy: Policy,
  option: AgentRunOption,
  ctx: OptionPolicyContext,
): OptionPolicyCheck {
  const actionKind = optionActionKind(option.id);
  if (actionKind !== null && !policy.agent.actions.includes(actionKind)) {
    return {
      ok: false,
      reason: `policy agent.actions does not allow ${actionKind}`,
      evaluations: [],
    };
  }
  if (option.plan.instructions.length === 0) {
    return {
      ok: false,
      reason: "option plan contains no instructions",
      evaluations: [],
    };
  }
  const programs = [...new Set(option.plan.instructions.map((ix) => ix.programId))];
  let executionDiscountBps = ctx.executionDiscountBps ?? option.effect.executionDiscountBps;
  if (executionDiscountBps === undefined && option.effect.trancheUsd !== undefined && option.effect.proceedsUsd !== undefined) {
    executionDiscountBps = swapExecutionDiscountBps(option.effect.trancheUsd, option.effect.proceedsUsd, "1");
  }
  if (executionDiscountBps === undefined && actionKind !== null && policy.maxExecutionDiscountBps < 10000) {
    return {
      ok: false,
      reason: "executionDiscountBps could not be verified against policy maxExecutionDiscountBps",
      evaluations: [],
    };
  }
  const poolImpact = ctx.poolImpact
    ?? (option.effect.poolImpactBps !== undefined
      ? { asset: option.id.split(".").at(-1) ?? option.id, bps: option.effect.poolImpactBps }
      : undefined);
  const postLeverage = ctx.postLeverage ?? option.effect.leverage;
  const riskForEval = postLeverage !== undefined ? { ...ctx.risk, leverage: postLeverage } : ctx.risk;
  const allEvals = evaluate(policy, {
    snapshot: ctx.snapshot,
    risk: riskForEval,
    ...(ctx.stableAssets ? { stableAssets: ctx.stableAssets } : {}),
    programs,
    ...(executionDiscountBps !== undefined ? { executionDiscountBps } : {}),
    ...(poolImpact ? { poolImpactBps: [poolImpact] } : {}),
    ...(ctx.providerSpreadBps !== undefined ? { providerSpreadBps: ctx.providerSpreadBps } : {}),
  });

  const relevant = allEvals.filter((e) => {
    if (e.rule === "allowedPrograms" || e.rule === "executionDiscount" || e.rule === "providerSpread") return true;
    if (e.rule === "poolImpact" || e.rule.startsWith("poolImpact:")) return true;
    if (e.rule === "leverage" && postLeverage !== undefined) return true;
    return false;
  });

  const breached = relevant.filter((e) => {
    if (e.state !== "breach") return false;
    if (e.rule === "leverage" && postLeverage !== undefined) {
      // Allow an option that strictly lowers leverage when the treasury is already above maxLeverage.
      if (compare(ctx.risk.leverage, policy.maxLeverage) > 0 && compare(postLeverage, ctx.risk.leverage) < 0) {
        return false;
      }
    }
    return true;
  });

  if (breached.length > 0) {
    const allowedSet = policy.allowedPrograms ? new Set(policy.allowedPrograms) : null;
    const parts = breached.map((b) => {
      if (b.rule === "allowedPrograms" && allowedSet) {
        const outside = programs.filter((p) => !allowedSet.has(p));
        return `allowedPrograms (${outside.join(", ")} outside signed allow list)`;
      }
      return `${b.rule} (${b.current} exceeds limit ${b.limit})`;
    });
    return { ok: false, reason: parts.join("; "), evaluations: breached };
  }
  return { ok: true, evaluations: relevant };
}

/** Builds the swap plan for a sized sale and checks the plan sells exactly that and buys at least the floor. */
async function swapOption(
  input: SizeOptionsInput,
  sale: SaleSize,
  quote: AssetRef,
  slippageBps: number,
  quotePriceUsd: Exact,
): Promise<AgentRunOption | string> {
  const planner = input.swap!;
  const env = buildEnv(input.treasury.snapshot, sale.vaultIndex);
  const plan = await planner({ env, sell: sale.sell, buy: quote, sellAmount: sale.sellAmount, minBuyAmount: sale.minBuyAmount, maxSlippageBps: slippageBps });
  const sellUnits = units(sale.sellAmount, sale.sell.decimals);
  const minBuyUnits = units(sale.minBuyAmount, quote.decimals);
  if (plan.vaultIndex !== sale.vaultIndex) return `the swap route is for vault ${plan.vaultIndex}, not vault ${sale.vaultIndex}`;
  if (plan.instructions.length === 0) return "the swap route built an empty plan";
  const swaps = plan.actions.filter((a) => a.kind === "swap");
  const action = swaps[0];
  if (swaps.length !== 1 || action === undefined || action.kind !== "swap") return "the swap route does not decode to exactly one swap";
  if (action.sell.mint !== sale.sell.mint || action.buy.mint !== quote.mint) return "the swap route trades other assets than the sized sale";
  if (compare(action.sellAmount, sellUnits) !== 0) return `the swap route sells ${action.sellAmount}, the sized sale is ${sellUnits}`;
  if (compare(action.minBuyAmount, minBuyUnits) < 0) return `the swap route accepts ${action.minBuyAmount} ${assetLabel(quote)}, below the floor of ${minBuyUnits}`;
  const effectiveMinBuy = min(minBuyUnits, action.minBuyAmount);
  const executionDiscountBps = swapExecutionDiscountBps(sale.trancheUsd, effectiveMinBuy, quotePriceUsd);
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
    effect: { ...sale.effect, sellAmount: sellUnits, minBuyAmount: minBuyUnits, executionDiscountBps: normalize(executionDiscountBps) },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "failed";
}

/** Steps 3 and 4: evaluate and size. Pure apart from the planners and venues it is given. */
export async function sizeOptions(input: SizeOptionsInput): Promise<ToolsResult> {
  const config = resolved(input.config);
  const clock = input.clock ?? (input.now === undefined ? Date.now : () => input.now!);
  const now = clock();
  const transactionIndex = nextTransactionIndex(input.treasury.snapshot);
  const inputs = namedInputs(input.treasury, input.market, now, config.maxAgeMs);
  const advised = (reasons: string[], evaluations: ToolsResult["evaluations"] = [], refused: RefusedOption[] = []): ToolsResult =>
    ({ status: "advised", reasons, ...(refused.length > 0 ? { refused } : {}), inputs, evaluations, options: [], transactionIndex });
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

  const spreadBreach = open.find((e) => e.rule === "providerSpread");
  if (spreadBreach) {
    return advised(
      [`providerSpread (${spreadBreach.current} bps exceeds policy maxProviderSpreadBps ${spreadBreach.limit}); advising only.`],
      assessment.evaluations,
    );
  }

  const actions = new Set(input.policy.agent.actions);
  const options: AgentRunOption[] = [];
  const refused: RefusedOption[] = [];
  const reasons: string[] = [];
  const grossBefore = sum(assessment.risk.exposure.map((e) => e.grossUsd));
  const saleCtx = {
    policy: input.policy, assessment, market: input.market, quote: config.quote,
    slippageBps: config.swapSlippageBps, now, maxAgeMs: config.maxAgeMs,
  };
  const recordRefused = (entry: RefusedOption) => {
    if (!refused.some((r) => r.id === entry.id)) refused.push(entry);
    reasons.push(`${entry.id}: refused by policy (${entry.reason})`);
  };
  const offerSale = async (sale: SaleSize) => {
    const id = optionId("swap", sale.rule === "runway" ? "runway" : "singleasset", sale.asset);
    const quotePrice = input.market.prices[config.quote.mint];
    if (!quotePrice) {
      reasons.push(`${sale.rule}: missing CoinGecko price for ${assetLabel(config.quote)}.`);
      return;
    }
    const minBuyUnits = units(sale.minBuyAmount, config.quote.decimals);
    const preDiscountBps = swapExecutionDiscountBps(sale.trancheUsd, minBuyUnits, quotePrice.value);
    const preBreaches = evaluate(input.policy, {
      snapshot: input.treasury.snapshot,
      risk: assessment.risk,
      stableAssets: assessment.stableAssets,
      executionDiscountBps: preDiscountBps,
      poolImpactBps: [{ asset: sale.asset, bps: sale.poolImpactBps }],
    }).filter((e) => e.state === "breach" && (e.rule === "executionDiscount" || e.rule === "poolImpact" || e.rule.startsWith("poolImpact:")));
    if (preBreaches.length > 0) {
      recordRefused({
        id,
        reason: preBreaches.map((b) => `${b.rule} (${b.current} exceeds limit ${b.limit})`).join("; "),
        evaluations: preBreaches,
      });
      return;
    }
    try {
      const option = await swapOption(input, sale, config.quote, config.swapSlippageBps, quotePrice.value);
      if (typeof option === "string") {
        reasons.push(`${sale.rule}: ${option}`);
        return;
      }
      const navAfter = add(subtract(assessment.navUsd, sale.trancheUsd), sale.proceedsUsd);
      const grossAfter = add(subtract(grossBefore, sale.trancheUsd), sale.proceedsUsd);
      const postLeverage = compare(navAfter, "0") > 0
        ? divide(grossAfter, navAfter, { places: WORK_PLACES, rounding: "ceil" })
        : assessment.risk.leverage;
      const check = evaluateOptionPolicy(input.policy, option, {
        snapshot: input.treasury.snapshot,
        risk: assessment.risk,
        stableAssets: assessment.stableAssets,
        executionDiscountBps: option.effect.executionDiscountBps,
        poolImpact: { asset: sale.asset, bps: sale.poolImpactBps },
        postLeverage,
        providerSpreadBps: input.extras?.providerSpreadBps,
      });
      if (!check.ok) {
        recordRefused({ id: option.id, reason: check.reason, evaluations: check.evaluations });
        return;
      }
      if (!options.some((o) => o.id === option.id)) options.push(option);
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
        clock, maxAgeMs: config.maxAgeMs,
      }, subject);
      reasons.push(...r.reasons);
      for (const entry of r.refused) {
        if (!refused.some((x) => x.id === entry.id)) refused.push(entry);
      }
      for (const o of r.options) {
        const check = evaluateOptionPolicy(input.policy, o, {
          snapshot: input.treasury.snapshot,
          risk: assessment.risk,
          stableAssets: assessment.stableAssets,
          executionDiscountBps: o.effect.executionDiscountBps,
          postLeverage: o.effect.leverage,
          providerSpreadBps: input.extras?.providerSpreadBps,
        });
        if (!check.ok) {
          recordRefused({ id: o.id, reason: check.reason, evaluations: check.evaluations });
        } else if (!options.some((x) => x.id === o.id)) {
          options.push(o);
        }
      }
    } else {
      reasons.push(`${e.rule}: the agent has no sizer for this rule and advises the signers.`);
    }
  }
  if (options.length === 0) return { ...advised(reasons, assessment.evaluations, refused), risk: assessment.risk, stableAssets: assessment.stableAssets };
  const finalInputs = namedInputs(input.treasury, input.market, clock(), config.maxAgeMs);
  if (finalInputs.some((row, i) => row.stale && !inputs[i]?.stale)) {
    return { ...advised(["Treasury inputs expired while sizing. Refresh before proposing."]), inputs: finalInputs };
  }
  return {
    status: "options",
    reasons,
    ...(refused.length > 0 ? { refused } : {}),
    inputs,
    evaluations: assessment.evaluations,
    options,
    transactionIndex,
    risk: assessment.risk,
    stableAssets: assessment.stableAssets,
  };
}

export interface RunToolsInput extends Omit<SizeOptionsInput, "treasury" | "market"> {
  source: TreasurySource;
  multisig: Address;
  /** The CoinGecko adapter (`createCoinGecko` from `@opensquadron/market`); absent when no key is configured. */
  coingecko: MarketData | undefined;
}

/** Steps 1 to 4 in one call: read the treasury and CoinGecko, then evaluate and size. */
export async function runTools(input: RunToolsInput): Promise<ToolsResult & { treasury: TreasuryRead; market: MarketRead }> {
  const clock = input.clock ?? (input.now === undefined ? Date.now : () => input.now!);
  const treasury = await readTreasury(input.source, input.multisig, clock);
  const quote = input.config?.quote ?? USDC;
  const held = treasury.balances.filter((b) => b.holder === "vault" && b.amount !== "0").map((b) => b.asset.mint);
  const market = await readCoinGecko(input.coingecko, [...held, quote.mint], held.filter((m) => m !== quote.mint), clock);
  const result = await sizeOptions({ ...input, treasury, market, clock });
  return { ...result, treasury, market };
}
