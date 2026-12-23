/**
 * Table tests of the agent tools on the breach fixture: options with exact amounts capped by pool impact,
 * tranches when the cap binds, and `advised` with no option when there is no price reading.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarketData, ValuedBalance } from "@opensquadron/contracts";
import { AgentRunOptionSchema } from "@opensquadron/contracts/agentic";
import type { Policy } from "@opensquadron/contracts/agentic";
import { add, calculatePoolImpactBps, compare, divide, multiply, subtract } from "@opensquadron/risk";
import { USDC_MINT, WRAPPED_SOL_MINT, assessTreasury, concentrationSaleUsd, proceedsSaleUsd, readMarket, readTreasury, runTools, usable } from "./index.ts";
import type { SwapPlanner, ToolsResult } from "./index.ts";
import { sqrtCeil } from "./exact.ts";
import * as F from "./fixtures/treasury.ts";

const BREACH = [F.holding(F.SOL, "1000000000000"), F.holding(F.USDC_REF, "50000000000"), F.holding(F.THIN, "500000000000")];
const THIN_HEAVY = [F.holding(F.SOL, "400000000000"), F.holding(F.USDC_REF, "100000000000"), F.holding(F.THIN, "700000000000")];
const SWAP_ONLY = F.policy({
  monthlySpendUsd: "10000", hedgeBandPct: [{ symbol: "SOL", min: 0, max: 100 }],
  agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap"] },
});

test("the assessment matches net treasury accounting and names every position input", async () => {
  const leg = { ...F.short("250"), accruedFeesUsd: "10.00000001", unrealizedPnlUsd: "-3", closeFeeUsd: "4" };
  const source = F.source([F.holding(F.SOL, "1000000000")], [leg]);
  const input = { source, multisig: F.MULTISIG, market: F.market(), policy: F.policy(), now: F.NOW };
  const result = await runTools(input);
  const assessment = assessTreasury(input.policy, result.treasury, result.market, { now: F.NOW, maxAgeMs: 60_000 });
  assert(assessment.ok);
  assert.equal(assessment.assessment.navUsd, "20136.99999999");
  assert.equal(assessment.assessment.heldAtVenuesUsd, "19986.99999999");
  assert.equal(result.inputs.find(i => i.name.endsWith(".accruedFeesUsd"))?.value, "10.00000001");
  assert.equal(result.inputs.find(i => i.name.endsWith(".markPrice"))?.source, "jupiter");
  for (const invalid of [{ ...leg, accruedFeesUsd: undefined }, { ...leg, equityUsd: "20000" }, { ...leg, owner: F.AGENT }]) {
    const response = await runTools({ ...input, source: F.source(BREACH, [invalid]), swap: F.swapRoute().planner });
    assert.equal(response.status, "advised");
    assert.deepEqual(response.options, []);
    assert.match(response.reasons.join(" "), /settled venue equity/);
  }
});

test("verified idle venue equity changes NAV, never spendable cash or hedge legs, and records its own age", async () => {
  const source = F.source([F.holding(F.USDC_REF, "100000000")]);
  const row = { venue: "phoenix" as const, account: F.AGENT, owner: F.VAULT0,
    slot: 1001, observedAt: F.NOW - 1_001, amount: "50000000", valueUsd: "50" };
  for (const [amount, valueUsd, expected] of [["50000000", "50", "150"], ["0", "-0.000001", "99.999999"]] as const) {
    const idle = { ...row, amount, valueUsd };
    source.positionsWithEvidence = async () => ({ positions: [], observedAt: F.NOW, idleEquity: [idle] });
    const input = { source, multisig: F.MULTISIG, market: F.market(), policy: F.policy(), now: F.NOW };
    const result = await runTools(input);
    assert.equal(result.treasury.observedAt, idle.observedAt);
    assert.deepEqual(result.inputs.find(i => i.name.endsWith(".idleEquityUsd")),
      { name: `phoenix.${idle.account}.idleEquityUsd`, value: valueUsd, source: "phoenix",
        observedAt: idle.observedAt, slot: idle.slot, stale: false });
    const assess = (maxAgeMs: number) => assessTreasury(input.policy, result.treasury, result.market, { now: F.NOW, maxAgeMs });
    const assessment = assess(60_000);
    assert(assessment.ok);
    assert.equal(assessment.assessment.navUsd, expected);
    assert.equal(assessment.assessment.heldAtVenuesUsd, valueUsd);
    assert.equal(assessment.assessment.risk.liquidReservesUsd, "100");
    assert.deepEqual(assessment.assessment.positions, []);
    assert.equal(assess(1_000).ok, false);
  }
  source.positionsWithEvidence = async () => ({ positions: [], observedAt: F.NOW,
    idleEquity: [{ ...row, observedAt: F.NOW - 60_001 }] });
  await assert.rejects(readTreasury(source, F.MULTISIG, () => F.NOW), /evidence/);
});

test("oldest holdings, mark and publication time survive the read and a slow swap quote", async () => {
  const source = F.source(BREACH);
  let at = F.NOW;
  const clock = () => at;
  source.positionsWithEvidence = async () => ({ positions: [], observedAt: F.NOW - 200 });
  source.balancesWithEvidence = async () => ({ balances: BREACH, observedAt: F.NOW - 60_000 });
  assert.equal((await readTreasury(source, F.MULTISIG, clock)).observedAt, F.NOW - 60_000);
  const planner = F.swapRoute().planner;
  const result = await runTools({
    source, multisig: F.MULTISIG, market: F.market(), policy: SWAP_ONLY, clock,
    swap: async request => { at = F.NOW + 1; return planner(request); },
  });
  assert.equal(result.status, "advised");
  assert(result.inputs.some(i => i.name.startsWith("vault.") && i.stale));
  assert.deepEqual(result.options, []);
  await assert.rejects(readTreasury(source, F.MULTISIG, clock), /evidence/);
  for (const change of [{ observedAt: F.NOW + 1 }, { observedAt: F.NOW - 60_001 }, { value: "0" }]) {
    assert.equal(usable({ source: "cmc", value: "1", stale: false, observedAt: F.NOW, sourceAt: F.NOW, ...change }, F.NOW, 120_000), false);
  }
});

test("an expired or mismatched hedge quote cannot reach the plan builder", async () => {
  const venue = F.perpsVenue();
  const quote = venue.quote;
  for (const bad of [{ observedAt: F.NOW - 60_001 }, { observedAt: F.NOW + 1 }, { venue: "phoenix" as const }]) {
    venue.quote = async (ctx, request) => ({ ...await quote(ctx, request), ...bad });
    const result = await runTools({
      multisig: F.MULTISIG, source: F.source(BREACH), market: F.market(), policy: F.policy(),
      hedge: { venues: [venue], ctx: { rpc: null as never, now: F.NOW } }, now: F.NOW,
    });
    assert.equal(result.status, "advised");
    assert.equal(venue.opened.length, 0);
  }
});

interface Case {
  name: string;
  balances: ValuedBalance[];
  policy?: Policy;
  market?: Pick<MarketData, "prices" | "pools"> | undefined;
  swap?: SwapPlanner | "none";
  venue?: "none" | "closed";
  positions?: ReturnType<typeof F.short>[];
  status: ToolsResult["status"];
  ids: string[];
  /** Exact figures per option id. */
  expect?: Record<string, Record<string, string>>;
  reason?: RegExp;
}

const thinId = `swap.singleasset.${F.THIN_MINT.toLowerCase()}`;
const thinRunwayId = `swap.runway.${F.THIN_MINT.toLowerCase()}`;

const cases: Case[] = [
  {
    name: "breach fixture: runway, single asset and hedge band each give options in rule order",
    balances: BREACH, status: "options",
    ids: ["swap.runway.sol", thinRunwayId, "swap.singleasset.sol", "hedge.sol.jupiter.open"],
    expect: {
      // Deep SOL pool: the cap (202020.20 USD) does not bind; one tranche restores the rule.
      "swap.runway.sol": { sellAmount: "468.3058", saleUsd: "70245.87", trancheUsd: "70245.87", tranches: "1", poolImpactBps: "35.0001", runway: "6" },
      // Thin pool: the whole holding (100000 USD) is needed and more; the 100 bps cap allows 2020.20 USD a tranche.
      [thinRunwayId]: { sellAmount: "100000", saleUsd: "100000", capUsd: "2020.2", trancheUsd: "2000", tranches: "50", poolImpactBps: "99.01", runway: "2.59" },
      "swap.singleasset.sol": { sellAmount: "200.12", saleUsd: "30018", tranches: "1", "singleAsset:SOL": "40" },
      "hedge.sol.jupiter.open": { notionalUsd: "30000", collateralUsd: "15000", "hedgeBand:SOL": "20", leverage: "1.1" },
    },
  },
  {
    name: "thin long-tail pool: the pool-impact cap binds and the sale splits in 11 tranches",
    balances: THIN_HEAVY, policy: SWAP_ONLY, status: "options", ids: [thinId],
    expect: {
      [thinId]: {
        saleUsd: "20782.52", capUsd: "2020.2", tranches: "11", trancheUsd: "1889.32", sellAmount: "94466",
        poolImpactBps: "93.582", minBuyAmount: "1862.281174", [`singleAsset:${F.THIN_MINT}`]: "46.04",
      },
    },
  },
  {
    name: "a hedge above its band closes the part of the short over the band",
    balances: BREACH, positions: [F.short("120000")],
    policy: F.policy({ monthlySpendUsd: "0", maxSingleAssetPct: 60, hedgeBandPct: [{ symbol: "SOL", min: 20, max: 60 }] }),
    status: "options", ids: ["hedge.sol.jupiter.close"],
    expect: { "hedge.sol.jupiter.close": { closeFraction: "0.25", closeUsd: "30000", "hedgeBand:SOL": "60" } },
  },
  {
    name: "the price read fails: advised, no option",
    balances: BREACH, market: F.market({ failPrices: true }), status: "advised", ids: [], reason: /^Market prices: request failed\.$/,
  },
  {
    name: "a stale price for a holding: advised, no option",
    balances: BREACH, market: F.market({ stale: ["SOL"] }), status: "advised", ids: [], reason: /No fresh price for SOL/,
  },
  {
    name: "no provider has a price for the long-tail token: advised, no option",
    balances: BREACH, market: F.market({ prices: { SOL: "150", [USDC_MINT]: "1" } }), status: "advised", ids: [], reason: /No fresh price/,
  },
  {
    name: "no pool listed for the asset over its cap: no swap for it",
    balances: THIN_HEAVY, policy: SWAP_ONLY, market: F.market({ reserves: { [WRAPPED_SOL_MINT]: "40000000" } }),
    status: "advised", ids: [], reason: /No pool is listed|No fresh pool/,
  },
  {
    name: "the policy allows hedges only: no swap option",
    balances: BREACH, policy: F.policy({ agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["hedge"] } }),
    status: "options", ids: ["hedge.sol.jupiter.open"],
  },
  {
    name: "the venue is not tradable: the hedge is left out with its reason",
    balances: BREACH, policy: F.policy({ agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["hedge"] } }), venue: "closed",
    status: "advised", ids: [], reason: /not tradable \(gate not passed\)/,
  },
  {
    name: "a route that sells another amount than sized is refused",
    balances: THIN_HEAVY, policy: SWAP_ONLY, swap: F.swapRoute((r) => ({ sellAmount: (BigInt(r.sellAmount) + 1n).toString() })).planner,
    status: "advised", ids: [], reason: /the swap route sells/,
  },
  {
    name: "a route that accepts less than the floor is refused",
    balances: THIN_HEAVY, policy: SWAP_ONLY, swap: F.swapRoute(() => ({ minBuyAmount: "1" })).planner,
    status: "advised", ids: [], reason: /below the floor/,
  },
  {
    name: "every rule passes: advised",
    balances: [F.holding(F.SOL, "100000000000"), F.holding(F.USDC_REF, "200000000000")],
    policy: F.policy({ monthlySpendUsd: "10000", hedgeBandPct: [] }), status: "advised", ids: [], reason: /Every rule passes/,
  },
];

for (const c of cases) {
  test(c.name, async () => {
    const swap = c.swap === "none" ? undefined : c.swap ?? F.swapRoute().planner;
    const venue = F.perpsVenue({ tradable: c.venue !== "closed" });
    const result = await runTools({
      source: F.source(c.balances, c.positions ?? []), multisig: F.MULTISIG,
      market: "market" in c ? c.market : F.market(),
      policy: c.policy ?? F.policy(), ...(swap ? { swap } : {}),
      ...(c.venue === "none" ? {} : { hedge: { venues: [venue], ctx: { rpc: null as never, now: F.NOW } } }),
      now: F.NOW,
    });
    assert.equal(result.status, c.status, result.reasons.join(" | "));
    assert.deepEqual(result.options.map((o) => o.id), c.ids);
    assert.equal(result.transactionIndex, "8");
    if (c.status === "advised") assert.equal(result.options.length, 0);
    if (c.reason) assert.ok(result.reasons.some((r) => c.reason!.test(r)), `no reason matches ${c.reason}: ${result.reasons.join(" | ")}`);
    for (const o of result.options) {
      assert.ok(AgentRunOptionSchema.safeParse(o).success, `option ${o.id} fits the contract`);
      if (o.id.startsWith("swap.")) {
        // Every swap stays within the pool-impact cap, and its amounts are exact strings.
        const cap = String((c.policy ?? F.policy()).maxPoolImpactBps);
        assert.ok(compare(o.effect.poolImpactBps!, cap) <= 0, `${o.id} impact ${o.effect.poolImpactBps} within ${cap}`);
        assert.ok(compare(o.effect.trancheUsd!, o.effect.capUsd!) <= 0, `${o.id} tranche within the cap`);
        const action = o.plan.actions[0];
        assert.ok(action?.kind === "swap");
        assert.equal(action.sellAmount, o.effect.sellAmount);
      }
    }
    for (const [id, figures] of Object.entries(c.expect ?? {})) {
      const o = result.options.find((x) => x.id === id);
      assert.ok(o, `option ${id}`);
      for (const [k, v] of Object.entries(figures)) assert.equal(o.effect[k], v, `${id} ${k}`);
    }
  });
}

test("the first provider still fresh enough to size on is kept as a plain reading", async () => {
  const quote = (value: string, source: "cmc" | "jupiter", ageMs: number) => ({ value, source, observedAt: F.NOW, sourceAt: F.NOW - ageMs, stale: false });
  const both = (ageMs: number) => ({ ...quote("150", "cmc", ageMs), readings: [quote("150", "cmc", ageMs), quote("151", "jupiter", 0)], disagreement: { bps: 67 } });
  const read = (ageMs: number) => readMarket({ prices: async () => ({ SOL: both(ageMs) }), pools: async () => { throw new Error("https://secret.example"); } }, ["SOL"], ["SOL"], () => F.NOW);
  assert.deepEqual((await read(30_000)).prices.SOL, quote("150", "cmc", 30_000));
  // CoinMarketCap is within the composite reader's two minutes but past the sizing limit of one.
  const later = await read(90_000);
  assert.deepEqual(later.prices.SOL, quote("151", "jupiter", 0));
  assert.deepEqual(later.gaps, ["Pools for SOL: request failed."]);
});

test("no price reading: the inputs still name the vault amounts read from chain, and no price", async () => {
  const result = await runTools({ source: F.source(BREACH), multisig: F.MULTISIG, market: undefined, policy: F.policy(), swap: F.swapRoute().planner, now: F.NOW });
  assert.equal(result.status, "advised");
  assert.deepEqual(result.options, []);
  assert.deepEqual(result.evaluations, []);
  assert.ok(result.inputs.length === 3 && result.inputs.every((i) => i.source === "chain"));
});

test("the tranche impact is the risk package's figure for the exact raw amount sold", async () => {
  const result = await runTools({ source: F.source(THIN_HEAVY), multisig: F.MULTISIG, market: F.market(), policy: SWAP_ONLY, swap: F.swapRoute().planner, now: F.NOW });
  const o = result.options[0]!;
  const usd = multiply(o.effect.sellAmount!, "0.02");
  const pools = [{ pool: F.THIN_POOL, dex: "raydium", baseMint: F.THIN_MINT, quoteMint: USDC_MINT, reserveUsd: "400000", volume24hUsd: "0", source: "dexscreener" as const, observedAt: F.NOW }];
  assert.equal(calculatePoolImpactBps(usd, pools, F.THIN_MINT), "93.582");
  // One more cent of the restoring sale would not be needed: the sale is the smallest that restores the cap.
  const restores = (s: string) => compare(multiply(subtract("140000", s), add("200000", s)), subtract(multiply("120000", add("200000", s)), multiply("0.4", multiply(s, s)))) <= 0;
  assert.ok(restores(o.effect.saleUsd!));
  assert.ok(!restores(subtract(o.effect.saleUsd!, "0.01")));
});

test("sizing formulas: smallest restoring sale, proceeds sale and the square root round up", () => {
  assert.equal(concentrationSaleUsd("140000", "300000", 40, "200000"), "20782.52");
  assert.equal(concentrationSaleUsd("100000", "300000", 40, "200000"), "0");
  assert.equal(proceedsSaleUsd("70000", "20000000"), "70245.87");
  assert.equal(proceedsSaleUsd("300000", "200000"), null);
  assert.equal(sqrtCeil("2", 4), "1.4143");
  assert.equal(sqrtCeil("144", 2), "12");
});

test("the verified asset table matches the keyless readers of the market package", async () => {
  const { keylessAsset } = await import("@opensquadron/market");
  const { VERIFIED_ASSETS } = await import("./assess.ts");
  for (const [mint, symbol] of Object.entries(VERIFIED_ASSETS)) assert.equal(keylessAsset(mint)?.symbol, symbol, mint);
  for (const symbol of ["SOL", "USDC", "BTC", "ETH"]) assert.equal(VERIFIED_ASSETS[keylessAsset(symbol)!.mint], symbol);
});

test("AG-1: no option calls a program outside the signed allowedPrograms", async () => {
  const allowed = [F.address(99)]; // neither SWAP_PROGRAM nor PERP_PROGRAM
  const r = await runTools({
    source: F.source(BREACH),
    multisig: F.MULTISIG,
    market: F.market(),
    policy: F.policy({ allowedPrograms: allowed }),
    swap: F.swapRoute().planner,
    hedge: { venues: [F.perpsVenue()], ctx: { rpc: null as never, now: F.NOW } },
    now: F.NOW,
  });
  const outside = r.options.flatMap((o) => o.plan.instructions.map((ix) => ix.programId)).filter((p) => !allowed.includes(p));
  assert.deepEqual([...new Set(outside)], [], `options ${r.options.map((o) => o.id).join(", ")} call programs outside the policy`);
  assert.equal(r.status, "advised");
  assert.deepEqual(r.options, []);
  assert.ok((r.refused?.length ?? 0) >= 4);
  assert.ok(r.refused!.every((x) => x.reason.includes("allowedPrograms")));

  // Allowing only SWAP_PROGRAM admits swap options while still dropping the hedge option.
  const swapOnly = await runTools({
    source: F.source(BREACH),
    multisig: F.MULTISIG,
    market: F.market(),
    policy: F.policy({ allowedPrograms: [F.SWAP_PROGRAM] }),
    swap: F.swapRoute().planner,
    hedge: { venues: [F.perpsVenue()], ctx: { rpc: null as never, now: F.NOW } },
    now: F.NOW,
  });
  assert.equal(swapOnly.status, "options");
  assert.ok(swapOnly.options.every((o) => o.id.startsWith("swap.")));
  assert.ok(swapOnly.refused?.some((x) => x.id === "hedge.sol.jupiter.open" && x.reason.includes("allowedPrograms")));
});

test("AG-1: no option discounts execution below mark by more than maxExecutionDiscountBps", async () => {
  const swap = F.swapRoute();
  const venue = F.perpsVenue();
  const r = await runTools({
    source: F.source(BREACH),
    multisig: F.MULTISIG,
    market: F.market(),
    policy: F.policy({ maxExecutionDiscountBps: 10 }),
    swap: swap.planner,
    hedge: { venues: [venue], ctx: { rpc: null as never, now: F.NOW } },
    now: F.NOW,
  });
  for (const o of r.options.filter((x) => x.id.startsWith("swap."))) {
    const bps = multiply(divide(subtract(o.effect.trancheUsd!, o.effect.proceedsUsd!), o.effect.trancheUsd!, { places: 4, rounding: "ceil" }), "10000");
    assert.ok(compare(bps, "10") <= 0, `${o.id}: liquidity-adjusted discount ${bps} bps against a signed cap of 10 bps`);
  }
  assert.equal(r.status, "advised");
  assert.deepEqual(r.options, []);
  assert.equal(swap.requests.length, 0, "swap planner must not be invoked when sized sale exceeds maxExecutionDiscountBps");
  assert.equal(venue.opened.length, 0, "venue buildOpen must not be invoked when quote discount exceeds maxExecutionDiscountBps");
  assert.ok(r.refused?.some((x) => x.id === "swap.runway.sol" && x.reason.includes("executionDiscount")));
  assert.ok(r.refused?.some((x) => x.id === "hedge.sol.jupiter.open" && x.reason.includes("executionDiscount")));

  // Breached providerSpreadBps also refuses trade options.
  const spreadBlocked = await runTools({
    source: F.source(BREACH),
    multisig: F.MULTISIG,
    market: F.market(),
    policy: F.policy({ maxProviderSpreadBps: 50 }),
    swap: F.swapRoute().planner,
    hedge: { venues: [F.perpsVenue()], ctx: { rpc: null as never, now: F.NOW } },
    extras: { providerSpreadBps: "120" },
    now: F.NOW,
  });
  assert.equal(spreadBlocked.status, "advised");
  assert.deepEqual(spreadBlocked.options, []);
  assert.ok(spreadBlocked.reasons.some((line) => line.includes("providerSpread")));
});
