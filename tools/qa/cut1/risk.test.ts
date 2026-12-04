import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExposureLine, PerpMarket, PerpPosition, Reading, StressRow, ValuedBalance } from "@opensquadron/contracts";
import * as risk from "@opensquadron/risk";
import { f, Fraction, rounds } from "./fraction.ts";
import { audit } from "./audit.ts";

const decimals = ["0", "-0.000", "0.000000000000000001", "-0.000000000000000001", "1", "-1",
  "0.125", "-2.675", "999.999999999", "9007199254740993.000000001", "-18446744073709551615.99"];
const positive = ["0.000000000000000001", "1", "3", "7.125", "999999999999.999999999", "9007199254740993.01"];
const precisions = [0, 2, 8, 18].flatMap(places => rounds.map(rounding => ({ places, rounding })));
const reading = (value: string): Reading<string> => ({ value, source: "pyth", observedAt: 1_000,
  sourceAt: 900, stale: true, slot: 42, endpoint: "https://oracle.invalid" });

test("fraction oracle: exact helpers, signed rounding, and u64 dust", t => {
  const a = audit(t);
  for (const x of decimals) {
    a.equal("normalize", risk.normalize(x), f(x));
    a.equal("negate", risk.negate(x), f(x).negative());
    a.equal("abs", risk.abs(x), f(x).absolute());
    for (const y of decimals) {
      a.equal("add", risk.add(x, y), f(x).plus(f(y)));
      a.equal("subtract", risk.subtract(x, y), f(x).minus(f(y)));
      a.equal("multiply", risk.multiply(x, y), f(x).times(f(y)));
      assert.equal(risk.compare(x, y), f(x).order(f(y)));
      for (const p of precisions) {
        a.equal("quantize", risk.quantize(x, p), f(x), p);
        if (f(y).n !== 0n) a.equal("divide", risk.divide(x, y, p), f(x).over(f(y)), p);
      }
    }
  }
  a.equal("sum", risk.sum(decimals), decimals.map(f).reduce((x, y) => x.plus(y), f("0")));
  a.equal("sum", risk.sum([]), f("0"));
  for (const raw of ["0", "1", "9007199254740993", "18446744073709551615"]) {
    for (const places of [0, 6, 9, 18, 255]) {
      a.equal("fromRaw", risk.fromRaw(raw, places), new Fraction(BigInt(raw), 10n ** BigInt(places)));
      assert.equal(risk.toRaw(risk.fromRaw(raw, places), places, "towardZero"), raw);
    }
  }
  for (const x of ["0", "0.0000005", "1.0000005", "1.0000015", "9007199254.7409935"]) {
    for (const mode of rounds) {
      a.equal("toRaw", risk.toRaw(x, 6, mode), new Fraction(f(x).units(6, mode)));
    }
  }
  a.finish();
});

function market(): PerpMarket {
  return { venue: "jupiter", symbol: "SOL", mark: reading("130"), feeBps: 6,
    carryAprPct: reading("-3.5"), maxSizeUsd: "999999999999999999999999", minCollateralUsd: "0.0000001",
    maxLeverage: "10", active: true };
}

test("fraction oracle: hedge, collateral, leverage and venue minimum", t => {
  const a = audit(t);
  for (const exposure of ["0", ...positive]) for (const ratio of ["0", "0.0001", "33.333333333333", "50", "100"]) {
    const notional = f(exposure).times(f(ratio)).over(f("100"));
    a.equal("hedgeNotional", risk.calculateHedgeNotional(exposure, ratio), notional);
    for (const leverage of ["0.5", "1", "3", "7.125", "10"]) for (const places of [0, 6, 9]) {
      const needed = notional.over(f(leverage));
      a.equal("collateral", risk.calculateCollateral(notional.exact(), leverage, places), needed, { places, rounding: "ceil" });
      const request = risk.planHedge(exposure, ratio, leverage, market(), 97, places);
      const minimum = f(market().minCollateralUsd).at(places, "ceil");
      const required = f(needed.at(places, "ceil"));
      const collateral = notional.n === 0n ? f("0") : required.order(f(minimum)) >= 0 ? required : f(minimum);
      a.equal("planNotional", request.notionalUsd, notional);
      a.equal("planCollateral", request.collateralUsd, collateral);
      assert.deepEqual([request.symbol, request.side, request.maxSlippageBps], ["SOL", "short", 97]);
      if (notional.n > 0n) assert.ok(collateral.times(f(leverage)).order(notional) >= 0, "collateral covers requested leverage");
    }
  }
  for (const n of ["0", ...positive]) for (const equity of positive) for (const p of precisions) {
    a.equal("leverage", risk.calculateLeverage(n, equity, p), f(n).over(f(equity)), p);
  }
  a.equal("defaultLeverage", risk.calculateLeverage("1", "3"), new Fraction(1n, 3n), { places: 8, rounding: "halfEven" });
  a.finish();
});

test("fraction oracle: liquidation distance and signed ACT/365 carry", t => {
  const a = audit(t);
  for (const side of ["long", "short"] as const) for (const markPrice of positive) {
    for (const liquidationPrice of ["0", ...positive]) for (const p of precisions) {
      const delta = f(liquidationPrice).minus(f(markPrice)).times(f(side === "short" ? "100" : "-100"));
      a.equal("liquidationDistance", risk.liquidationDistancePct({ side, markPrice, liquidationPrice }, p), delta.over(f(markPrice)), p);
    }
  }
  a.equal("defaultDistance", risk.liquidationDistancePct({ side: "short", markPrice: "3", liquidationPrice: "4" }), new Fraction(100n, 3n), { places: 8, rounding: "halfEven" });
  for (const model of ["funding", "borrow"] as const) for (const side of ["long", "short"] as const) {
    for (const notional of ["0", "0.000001", "9007199254740993.01"]) for (const apr of ["-37.25", "0", ...(model === "funding" ? ["18.625"] : [])]) {
      for (const days of ["0", "0.5", "30", "365", "366"]) for (const p of precisions) {
        const input = reading(apr);
        const actual = risk.calculateCarry(notional, input, days, side, model, p);
        const signed = model === "funding" && side === "long" ? f(apr).negative() : f(apr);
        const carry = f(notional).times(signed).times(f(days)).over(f("36500"));
        a.equal("carry", actual.value, carry, p);
        assert.deepEqual({ ...actual, value: apr }, input, "carry preserves every provenance field");
      }
    }
  }
  a.equal("defaultCarry", risk.calculateCarry("100", reading("1"), "1", "short", "funding").value,
    new Fraction(1n, 365n), { places: 8, rounding: "halfEven" });
  a.finish();
});

function balance(mint: string, raw: string, places: number, price: string, holder: ValuedBalance["holder"] = "vault"): ValuedBalance {
  return { holder, vaultIndex: 0, owner: "treasury", asset: { mint, decimals: places, symbol: "SOL" },
    amount: raw, price: reading(price), valueUsd: "999", sharePct: "99", liquidityAdjustedUsd: "999" };
}

function position(symbol: string, side: PerpPosition["side"], notionalUsd: string): PerpPosition {
  return { venue: "jupiter", symbol, side, notionalUsd, account: "position", owner: "treasury", sizeBase: "1",
    entryPrice: "130", markPrice: "125", collateralUsd: "1234567", unrealizedPnlUsd: "-999999", liquidationPrice: "160", leverage: "3", health: "1" };
}

test("fraction oracle: valuation, equity NAV, beta exposure, gross legs and stress", t => {
  const a = audit(t);
  const input = [balance("SOL", "9007199254740993", 9, "130.123456789"), balance("staked-sol", "123456789", 6, "155.031"),
    balance("USDC", "100000000001", 6, "0.9975"), balance("venue-equity", "499999999", 6, "1", "jupiter"),
    balance("unmapped", "1", 18, "0.000000001")];
  const valued = input.map(risk.valueBalance);
  const values = input.map(row => new Fraction(BigInt(row.amount), 10n ** BigInt(row.asset.decimals)).times(f(row.price!.value)));
  for (const [i, row] of valued.entries()) {
    a.equal("valueBalance", row.valueUsd!, values[i]!);
    assert.deepEqual(row.price, input[i]!.price);
    assert.ok(!Object.hasOwn(row, "sharePct") && !Object.hasOwn(row, "liquidityAdjustedUsd"));
  }
  const nav = values.reduce((x, y) => x.plus(y), f("0"));
  a.equal("nav", risk.calculateNav(valued), nav);
  const positions = [position("SOL", "short", "10000.000000001"), position("SOL", "long", "2500.125"), position("BTC", "short", "900.01")];
  const beta = { "staked-sol": { asset: "SOL", beta: "0.999999999999999999" } };
  const expected = new Map<string, { spot: Fraction; perp: Fraction; gross: Fraction }>();
  const leg = (asset: string, spot: Fraction, perp: Fraction) => {
    const old = expected.get(asset) ?? { spot: f("0"), perp: f("0"), gross: f("0") };
    expected.set(asset, { spot: old.spot.plus(spot), perp: old.perp.plus(perp), gross: old.gross.plus(spot.absolute()).plus(perp.absolute()) });
  };
  input.forEach((row, i) => leg(row.asset.mint === "staked-sol" ? "SOL" : row.asset.mint,
    values[i]!.times(f(row.asset.mint === "staked-sol" ? beta["staked-sol"].beta : "1")), f("0")));
  positions.forEach(row => leg(row.symbol, f("0"), f(row.notionalUsd).times(f(row.side === "short" ? "-1" : "1"))));
  const scenarios: Pick<StressRow, "scenario" | "moves">[] = [{ scenario: "Asset decline and stablecoin depeg", moves: { SOL: "-35.25", USDC: "-7.5", BTC: "12.01", absent: "100" } },
    { scenario: "Zero move", moves: {} }, { scenario: "Stablecoin loss", moves: { USDC: "-100" } }];
  for (const p of precisions) {
    const actual = risk.calculateExposure(valued, positions, beta, p);
    assert.deepEqual(actual.map(row => row.asset), [...expected.keys()].sort());
    for (const row of actual) {
      const exp = expected.get(row.asset)!;
      a.equal("spot", row.spotUsd, exp.spot);
      a.equal("perp", row.perpUsd, exp.perp);
      a.equal("net", row.netUsd, exp.spot.plus(exp.perp));
      a.equal("gross", row.grossUsd, exp.gross);
      a.equal("navShare", row.navSharePct, exp.spot.plus(exp.perp).over(nav).times(f("100")), p);
    }
    const stress = risk.calculateStress(nav.exact(), actual, scenarios, p);
    for (const [i, row] of stress.entries()) {
      const moves: Record<string, string> = scenarios[i]!.moves;
      let change = f("0");
      for (const [asset, exp] of expected) change = change.plus(exp.spot.plus(exp.perp).times(f(moves[asset] ?? "0")).over(f("100")));
      a.equal("stressChange", row.changeUsd, change);
      a.equal("stressNav", row.navUsd, nav.plus(change));
      a.equal("stressPct", row.changePct, change.over(nav).times(f("100")), p);
    }
  }
  assert.deepEqual(risk.calculateExposure([], []), []);
  a.equal("emptyNav", risk.calculateNav([]), f("0"));
  const unknown = risk.valueBalance({ ...input[0]!, price: undefined });
  assert.equal(unknown.valueUsd, undefined);
  assert.throws(() => risk.calculateNav([unknown]), /Missing valuation/);
  a.finish();
});

test("fraction oracle: fully hedged NAV is flat to first order", t => {
  const a = audit(t);
  for (const spot of positive) {
    const short = risk.calculateHedgeNotional(spot, "100");
    const line: ExposureLine = { asset: "SOL", spotUsd: spot, perpUsd: `-${short}`, netUsd: "0", grossUsd: f(spot).times(f("2")).exact(), navSharePct: "0" };
    for (const move of ["-100", "-31.123456789", "0", "999.99"]) {
      const [row] = risk.calculateStress(spot, [line], [{ scenario: "Full hedge", moves: { SOL: move } }]);
      a.equal("flatNav", row!.navUsd, f(spot));
      a.equal("flatChange", row!.changeUsd, f("0"));
      a.equal("flatPct", row!.changePct, f("0"));
    }
  }
  a.finish();
});

test("risk boundaries: invalid inputs refuse instead of producing money", () => {
  const calls = [() => risk.divide("1", "0", { places: 8, rounding: "ceil" }),
    () => risk.fromRaw("18446744073709551616", 6), () => risk.toRaw("-0.1", 6, "floor"),
    () => risk.calculateHedgeNotional("1", "100.0001"), () => risk.calculateHedgeNotional("-1", "50"),
    () => risk.calculateCollateral("1", "0", 6), () => risk.calculateLeverage("1", "0"),
    () => risk.calculateCarry("1", reading("1"), "30", "short", "borrow"),
    () => risk.calculateCarry("1", reading("-1"), "-1", "long", "borrow"),
    () => risk.liquidationDistancePct({ side: "short", markPrice: "0", liquidationPrice: "1" }),
    () => risk.planHedge("1", "100", "11", market(), 50, 6),
    () => risk.planHedge("1", "100", "1", { ...market(), maxSizeUsd: "0.5" }, 50, 6),
    () => risk.planHedge("1", "100", "1", { ...market(), active: false }, 50, 6),
    () => risk.calculateStress("1", [], [{ scenario: "Invalid move", moves: { SOL: "-100.01" } }])];
  calls.forEach((call, i) => assert.throws(call, Error, `boundary ${i}`));
});
