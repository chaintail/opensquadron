import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exact, ExposureLine, PerpMarket, PerpPosition, Reading, ValuedBalance } from "@opensquadron/contracts";
import { HedgeRequestSchema, StressRowSchema } from "@opensquadron/contracts";
import {
  add, calculateCarry, calculateCollateral, calculateExposure, calculateHedgeNotional, calculateLeverage,
  calculateNav, calculateStress, compare, liquidationDistancePct, multiply, negate, planHedge, subtract, valueBalance,
} from "@opensquadron/risk";

const reading: Reading<Exact> = {
  value: "8", source: "jupiter", observedAt: 1000, sourceAt: 900, slot: 42, stale: true,
  endpoint: "https://rpc.example.org",
};
const market: PerpMarket = {
  venue: "jupiter", symbol: "SOL", mark: { ...reading, value: "125", stale: false }, feeBps: 6,
  carryAprPct: { ...reading, value: "-8" }, maxSizeUsd: "1000000", minCollateralUsd: "10", maxLeverage: "10", active: true,
};

function line(asset: string, spotUsd: Exact, perpUsd: Exact = "0"): ExposureLine {
  return {
    asset, spotUsd, perpUsd, netUsd: add(spotUsd, perpUsd),
    grossUsd: add(spotUsd, compare(perpUsd, "0") < 0 ? negate(perpUsd) : perpUsd), navSharePct: "0",
  };
}

function position(side: PerpPosition["side"], notionalUsd: Exact): PerpPosition {
  return {
    venue: "jupiter", symbol: "SOL", side, account: "position", owner: "vault", sizeBase: "0",
    notionalUsd, entryPrice: "125", markPrice: "125", collateralUsd: "0", unrealizedPnlUsd: "0",
    liquidationPrice: "150", leverage: "2", health: "1",
  };
}

for (const [exposure, ratio, expected] of [
  ["6000", "0", "0"], ["6000", "50", "3000"], ["6000", "100", "6000"],
  ["0", "100", "0"], ["123.456789", "12.5", "15.432098625"],
  ["9007199254740993.123456789", "100", "9007199254740993.123456789"],
] as const) {
  test(`hedge sizing: ${ratio}% of ${exposure}`, () => {
    assert.equal(calculateHedgeNotional(exposure, ratio), expected);
  });
}

test("collateral rounds upward, including sub-unit requirements; leverage uses current equity", () => {
  for (const [notional, leverage, places, expected] of [
    ["100", "3", 6, "33.333334"], ["0", "2", 6, "0"], ["0.00000001", "10", 6, "0.000001"],
    ["123", "0.5", 0, "246"], ["3000", "2", 6, "1500"],
  ] as const) {
    const collateral = calculateCollateral(notional, leverage, places);
    assert.equal(collateral, expected);
    assert.ok(compare(multiply(collateral, leverage), notional) >= 0);
  }
  assert.equal(calculateLeverage("100", "30"), "3.33333333");
  assert.equal(calculateLeverage("100", "25"), "4");
  assert.equal(calculateLeverage("0", "25"), "0");
  assert.equal(calculateLeverage("100", "30", { places: 2, rounding: "ceil" }), "3.34");
});

test("planner produces the frozen request shape and enforces size, leverage and minimum collateral", () => {
  const before = structuredClone(market);
  assert.deepEqual(planHedge("6000", "50", "2", market, 50, 6), {
    symbol: "SOL", side: "short", notionalUsd: "3000", collateralUsd: "1500", maxSlippageBps: 50,
  });
  assert.equal(planHedge("11", "100", "2", market, 0, 6).collateralUsd, "10");
  assert.equal(planHedge("0", "100", "2", market, 10000, 6).collateralUsd, "0");
  assert.equal(planHedge("11", "100", "2", { ...market, minCollateralUsd: "10.0000001" }, 0, 6).collateralUsd, "10.000001");
  HedgeRequestSchema.parse(planHedge("1000000", "100", "10", market, 50, 6));
  assert.deepEqual(market, before);
  for (const changed of [
    { ...market, active: false }, { ...market, maxSizeUsd: "2999.99" }, { ...market, maxLeverage: "1.99" },
    { ...market, mark: { ...market.mark, value: "0" } }, { ...market, minCollateralUsd: "-1" },
  ]) assert.throws(() => planHedge("6000", "50", "2", changed, 50, 6));
  for (const bps of [-1, 10001, 0.5, NaN, Infinity]) {
    assert.throws(() => planHedge("6000", "50", "2", market, bps, 6));
  }
});

for (const [side, markPrice, liquidationPrice, expected] of [
  ["short", "100", "125", "25"], ["long", "100", "75", "25"],
  ["short", "100", "100", "0"], ["long", "100", "100", "0"],
  ["short", "125", "100", "-20"], ["long", "75", "100", "-33.33333333"],
  ["long", "100", "0", "100"],
] as const) {
  test(`liquidation distance: ${side}, mark ${markPrice}, boundary ${liquidationPrice}`, () => {
    assert.equal(liquidationDistancePct({ side, markPrice, liquidationPrice }), expected);
  });
}

for (const [model, side, apr, days, expected] of [
  ["funding", "short", "8", "365", "800"], ["funding", "long", "8", "365", "-800"],
  ["funding", "short", "-8", "365", "-800"], ["funding", "long", "-8", "365", "800"],
  ["borrow", "short", "-8", "365", "-800"], ["borrow", "long", "-8", "365", "-800"],
  ["borrow", "short", "-3.65", "1", "-1"], ["funding", "short", "8", "0", "0"],
  ["funding", "short", "0", "365", "0"], ["funding", "short", "3.65", "0.5", "0.5"],
] as const) {
  test(`signed carry: ${model}, ${side}, ${apr}% for ${days} days`, () => {
    const rate = { ...reading, value: apr };
    assert.deepEqual(calculateCarry("10000", rate, days, side, model), { ...rate, value: expected });
    assert.equal(rate.value, apr);
  });
}

test("carry keeps large and tiny decimals exact and respects declared rounding", () => {
  assert.equal(calculateCarry("9007199254740993.123456789", { ...reading, value: "100" }, "365", "short", "funding", {
    places: 9, rounding: "halfEven",
  }).value, "9007199254740993.123456789");
  assert.equal(calculateCarry("1", { ...reading, value: "1" }, "1", "long", "funding", {
    places: 6, rounding: "floor",
  }).value, "-0.000028");
});

test("scenario strip: partial hedge reduces asset-move sensitivity without counting collateral as extra NAV", () => {
  const exposure = [line("SOL", "6000", "-3000"), line("BTC", "1000"), line("USDC", "3000")];
  const cases = [
    ["-50", "8500", "-1500", "-15"], ["-10", "9700", "-300", "-3"],
    ["0", "10000", "0", "0"], ["10", "10300", "300", "3"], ["50", "11500", "1500", "15"],
  ];
  for (const [move, navUsd, changeUsd, changePct] of cases) {
    const [result] = calculateStress("10000", exposure, [{ scenario: "SOL move", moves: { SOL: move! } }]);
    assert.deepEqual(result, { scenario: "SOL move", moves: { SOL: move }, navUsd, changeUsd, changePct });
    StressRowSchema.parse(result);
  }
});

test("joint asset crash and stablecoin depeg includes venue collateral once through exposure", () => {
  // The 3000 USDC comprises 1500 in the vault and 1500 at the venue, already part of NAV.
  const exposure = [line("SOL", "6000", "-3000"), line("BTC", "1000"), line("USDC", "3000")];
  const scenarios = [{ scenario: "Asset decline and USDC depeg", moves: { SOL: "-50", BTC: "-25", USDC: "-10" } }];
  const before = structuredClone({ exposure, scenarios });
  assert.deepEqual(calculateStress("10000", exposure, scenarios), [{
    ...scenarios[0], navUsd: "7950", changeUsd: "-2050", changePct: "-20.5",
  }]);
  assert.deepEqual({ exposure, scenarios }, before);
  assert.equal(calculateStress("10000", exposure, [{ scenario: "USDC loss", moves: { USDC: "-100" } }])[0]?.navUsd, "7000");
});

test("stress handles overhedges, offsetting legs, unknown moves, zero holdings and negative projected NAV", () => {
  const short = line("SOL", "100", "-300");
  assert.equal(calculateStress("10", [short], [{ scenario: "Rally", moves: { SOL: "100" } }])[0]?.navUsd, "-190");
  assert.equal(calculateStress("10", [{ ...line("SOL", "0"), grossUsd: "600" }], [
    { scenario: "Offset positions", moves: { SOL: "1000" } },
  ])[0]?.changeUsd, "0");
  assert.equal(calculateStress("10", [short], [{ scenario: "Other asset", moves: { BTC: "-100" } }])[0]?.changeUsd, "0");
  assert.equal(calculateStress("10", [], [{ scenario: "No holdings", moves: {} }])[0]?.navUsd, "10");
  assert.deepEqual(calculateStress("10", [], []), []);
});

test("stress uses only own asset keys, including asset names that match object prototype properties", () => {
  const exposure = [line("toString", "10"), line("__proto__", "20")];
  assert.equal(calculateStress("30", exposure, [{ scenario: "No move", moves: {} }])[0]?.changeUsd, "0");
  const moves: Record<string, Exact> = Object.fromEntries([["toString", "-10"], ["__proto__", "-50"]]);
  assert.equal(calculateStress("30", exposure, [{ scenario: "Both move", moves }])[0]?.changeUsd, "-11");
});

test("invalid arithmetic and inconsistent risk inputs fail explicitly", () => {
  for (const invalid of ["-1", "NaN", "1e3", "", " 1", "01"]) {
    assert.throws(() => calculateHedgeNotional(invalid, "50"));
  }
  for (const ratio of ["-1", "100.0001", "NaN"]) assert.throws(() => calculateHedgeNotional("10", ratio));
  for (const invalid of ["0", "-1"]) {
    assert.throws(() => calculateCollateral("100", invalid, 6));
    assert.throws(() => calculateLeverage("100", invalid));
    assert.throws(() => calculateStress(invalid, [], []));
    assert.throws(() => liquidationDistancePct({ side: "short", markPrice: invalid, liquidationPrice: "100" }));
  }
  assert.throws(() => calculateCollateral("100", "2", -1));
  assert.throws(() => calculateLeverage("-1", "100"));
  assert.throws(() => liquidationDistancePct({ side: "short", markPrice: "100", liquidationPrice: "-1" }));
  assert.throws(() => calculateCarry("100", reading, "365", "short", "borrow"), /signed cost/);
  assert.throws(() => calculateCarry("-1", reading, "1", "short", "funding"));
  assert.throws(() => calculateCarry("100", reading, "-1", "short", "funding"));
  assert.throws(() => calculateCarry("100", reading, "1", "invalid" as "short", "funding"));
  assert.throws(() => calculateCarry("100", reading, "1", "short", "invalid" as "funding"));
  const scenario = [{ scenario: "Decline", moves: { SOL: "-50" } }];
  const valid = line("SOL", "100");
  assert.throws(() => calculateStress("100", [valid, valid], scenario), /unique/);
  assert.throws(() => calculateStress("100", [line("", "100")], scenario), /nonempty/);
  assert.throws(() => calculateStress("100", [{ ...valid, netUsd: "99" }], scenario), /Net exposure/);
  assert.throws(() => calculateStress("100", [{ ...valid, grossUsd: "99" }], scenario), /Gross exposure/);
  assert.throws(() => calculateStress("100", [valid], [{ scenario: " ", moves: {} }]));
  for (const move of ["-100.000001", "NaN", "1e2"]) {
    assert.throws(() => calculateStress("100", [], [{ scenario: "Invalid move", moves: { SOL: move } }]));
  }
});

// Independent rational oracle: no production exact helpers or decimal division are used here.
function fraction(decimal: string): [bigint, bigint] {
  const [whole, digits = ""] = decimal.split(".");
  return [BigInt(whole! + digits), 10n ** BigInt(digits.length)];
}

test("property: 100% hedge is flat to first order across 256 generated portfolios and 11 price moves", () => {
  let state = 20261204n;
  const next = () => { state = (state * 1664525n + 1013904223n) % 4294967296n; return state; };
  const moves = ["-50", "-10", "-0.01", "-0.000001", "-0.00000001", "0", "0.00000001", "0.000001", "0.01", "10", "50"];
  for (let caseId = 0; caseId < 256; caseId++) {
    const amount = (next() * 1000000n + 1n).toString();
    const price = `${next() + 1n}.${(next() % 1000000000n).toString().padStart(9, "0")}`;
    const beta = `0.${(next() % 10000n + 1n).toString().padStart(5, "0")}`;
    const balances: ValuedBalance[] = [valueBalance({
      holder: "vault", vaultIndex: 0, owner: "vault", asset: { mint: "staked-sol", decimals: 6 },
      amount, price: { ...reading, value: price },
    })];
    const nav = calculateNav(balances);
    const betaMap = { "staked-sol": { asset: "SOL", beta } };
    const [unhedged] = calculateExposure(balances, [], betaMap);
    assert.ok(unhedged);
    const notional = calculateHedgeNotional(unhedged.netUsd, "100");
    // Derive expected sensitivity directly from integer token units, price and beta fractions.
    const [pn, pd] = fraction(price);
    const [bn, bd] = fraction(beta);
    const [hn, hd] = fraction(notional);
    assert.equal(hn * 1000000n * pd * bd, BigInt(amount) * pn * bn * hd, `notional ${caseId}`);
    const hedged = calculateExposure(balances, [position("short", notional)], betaMap);
    const scenarios = moves.map((move) => ({ scenario: `Move ${move}%`, moves: { SOL: move } }));
    const full = calculateStress(nav, hedged, scenarios);
    const bare = calculateStress(nav, [unhedged], scenarios);
    for (const [i, move] of moves.entries()) {
      assert.equal(full[i]?.changeUsd, "0", `full hedge ${caseId}, ${move}`);
      assert.equal(full[i]?.navUsd, nav);
      const [mn, md] = fraction(move);
      const [cn, cd] = fraction(bare[i]!.changeUsd);
      assert.equal(cn * 1000000n * pd * bd * md * 100n, BigInt(amount) * pn * bn * mn * cd, `unhedged ${caseId}, ${move}`);
    }
  }
});

test("existing filled exposure and a new full hedge cancel while pending requests add no exposure", () => {
  const balances: ValuedBalance[] = [{
    holder: "vault", vaultIndex: 0, owner: "vault", asset: { mint: "SOL", decimals: 9 }, amount: "80000000000", valueUsd: "10000",
  }];
  const existing = { ...position("short", "2500"), pending: { state: "pending", request: "request", expiresAt: 1000 } as const };
  const [current] = calculateExposure(balances, [existing]);
  assert.equal(current?.netUsd, "7500");
  const request = planHedge(current!.netUsd, "100", "2", market, 50, 6);
  const exposure = calculateExposure(balances, [existing, position("short", request.notionalUsd)]);
  assert.equal(calculateStress("10000", exposure, [{ scenario: "SOL decline", moves: { SOL: "-50" } }])[0]?.changeUsd, "0");
  assert.equal(subtract(current!.netUsd, request.notionalUsd), "0");
});
