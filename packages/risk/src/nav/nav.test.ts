import { test } from "node:test";
import assert from "node:assert/strict";
import type { PerpPosition, ValuedBalance } from "@opensquadron/contracts";
import { calculateExposure, calculateNav, calculateTreasuryValuation, calculateVenueEquity, checkedTreasuryTime, valueBalance } from "./index.ts";

function balance(mint: string, amount: string, price: string, decimals = 0): ValuedBalance {
  return valueBalance({ holder: "vault", vaultIndex: 0, owner: "vault", asset: { mint, decimals }, amount,
    price: { value: price, source: "pyth", observedAt: 1796385600000, sourceAt: 1796385599000, stale: false, slot: 123, endpoint: "https://rpc.invalid" } });
}
function position(symbol: string, side: "long" | "short", notionalUsd: string): PerpPosition {
  return { symbol, side, notionalUsd, venue: "jupiter", account: "position", owner: "vault", sizeBase: "1",
    markPrice: "1", entryPrice: "1", collateralUsd: "25", unrealizedPnlUsd: "3", liquidationPrice: "0", leverage: "2", health: "1" };
}

test("treasury evidence validates both observation and publication at completion", () => {
  const at = 1796385600000;
  assert.equal(checkedTreasuryTime({ observedAt: at, sourceAt: at - 60_000 }, at), at - 60_000);
  assert.equal(checkedTreasuryTime({ observedAt: at - 1500, sourceAt: at }, at), at - 1500);
  for (const patch of [{ observedAt: 0 }, { sourceAt: at + 1 }, { observedAt: at + 1 }, { stale: true },
    { sourceAt: at - 60_001 }, { observedAt: at - 60_001, sourceAt: at }, { sourceAt: 12.5 }]) {
    assert.throws(() => checkedTreasuryTime({ observedAt: at, ...patch }, at));
  }
});

test("settled venue accounts reconcile exact fees and reported equity once per margin account", () => {
  const leg = { ...position("SOL", "short", "125"), closeFeeUsd: "2.5" };
  for (const evidence of [{ equityUsd: "26.99999999" }, { accruedFeesUsd: "1.00000001" }]) {
    assert.deepEqual(calculateVenueEquity([{ ...leg, ...evidence }]), { heldAtVenuesUsd: "26.99999999", collateralUsd: "25" });
  }
  const first = { ...leg, venue: "phoenix" as const, accruedFeesUsd: "-1", equityUsd: "30" };
  const second = { ...first, symbol: "BTC", accruedFeesUsd: "2" };
  assert.deepEqual(calculateVenueEquity([first, second]), { heldAtVenuesUsd: "30", collateralUsd: "25" });
  for (const rows of [[leg], [first, first], [first, { ...second, owner: "other" }],
    [{ ...leg, accruedFeesUsd: "-2" }], [{ ...leg, accruedFeesUsd: "2", equityUsd: "27" }]]) {
    assert.throws(() => calculateVenueEquity(rows));
  }
});

test("shared Percolator margin needs consistent portfolio evidence", () => {
  const btc = { ...position("BTC", "short", "125"), venue: "percolator" as const };
  const eth = { ...btc, symbol: "ETH", unrealizedPnlUsd: "-1" };
  const reported = [btc, eth].map(leg => ({ ...leg, equityUsd: "26.9" }));
  assert.deepEqual(calculateVenueEquity(reported), { heldAtVenuesUsd: "26.9", collateralUsd: "25" });
  assert.deepEqual(calculateVenueEquity([btc, eth].map(leg => ({ ...leg, accruedFeesUsd: "0.05" }))),
    { heldAtVenuesUsd: "26.9", collateralUsd: "25" });
  assert.throws(() => calculateVenueEquity([btc, eth]));
  for (const conflict of [{ symbol: "BTC" }, { owner: "other" }, { collateralUsd: "24" }, { equityUsd: "27" }]) {
    assert.throws(() => calculateVenueEquity([reported[0]!, { ...reported[1]!, ...conflict }]));
  }
  assert.throws(() => calculateVenueEquity(reported.map(leg => ({ ...leg, venue: "jupiter" }))));
});

test("idle Phoenix equity changes only held margin and the NAV denominator, even without any open position", () => {
  const snapshot = { vaults: [{ index: 0, address: "vault" }], slot: 123 };
  const at = 1796385600000;
  const idle = { venue: "phoenix" as const, owner: "vault", account: "trader", amount: "50000000", valueUsd: "50", slot: 123, observedAt: at };
  const empty = calculateTreasuryValuation(snapshot, [], [], at, undefined, undefined, [idle]);
  assert.deepEqual(empty, { balances: [], exposure: [], navUsd: "50", collateralUsd: "50", heldAtVenuesUsd: "50" });
  const holdings = [balance("SOL", "2", "50")];
  const priced = calculateTreasuryValuation(snapshot, holdings, [], at, undefined, undefined, [idle]);
  assert.equal(priced.navUsd, "150");
  assert.equal(priced.exposure[0]?.spotUsd, "100");
  assert.equal(priced.exposure[0]?.navSharePct, "66.66666667");
  const zero = calculateTreasuryValuation(snapshot, holdings, [], at, undefined, undefined, [{ ...idle, amount: "0", valueUsd: "0" }]);
  assert.deepEqual(zero, calculateTreasuryValuation(snapshot, holdings, [], at));
  const large = { ...idle, amount: "9007199254740993", valueUsd: "9007199254.740993" };
  assert.equal(calculateTreasuryValuation(snapshot, holdings, [], at, undefined, undefined, [large]).navUsd, "9007199354.740993");
});

test("idle Phoenix debt is signed equity and cannot fund reserves or become unsigned collateral", () => {
  const at = 1796385600000;
  const snapshot = { vaults: [{ index: 0, address: "vault" }], slot: 123 };
  const debt = { venue: "phoenix" as const, owner: "vault", account: "trader", amount: "0", valueUsd: "-0.000001", slot: 124, observedAt: at };
  const priced = calculateTreasuryValuation(snapshot, [balance("SOL", "2", "50")], [], at, undefined, undefined, [debt]);
  assert.equal(priced.navUsd, "99.999999");
  assert.equal(priced.heldAtVenuesUsd, "-0.000001");
  assert.equal(priced.collateralUsd, "0");
  assert.throws(() => calculateTreasuryValuation(snapshot, [], [], at, undefined, undefined, [debt]), /negative/);
});

test("a shared active Phoenix trader and a different idle vault each contribute once", () => {
  const at = 1796385600000;
  const snapshot = { vaults: [{ index: 0, address: "vault" }, { index: 2, address: "second" }], slot: 123 };
  const idle = { venue: "phoenix" as const, owner: "second", account: "trader", amount: "50000000", valueUsd: "50", slot: 123, observedAt: at };
  const first = { ...position("BTC", "long", "80"), venue: "phoenix" as const, equityUsd: "30" };
  const second = { ...first, symbol: "ETH", notionalUsd: "60" };
  const value = calculateTreasuryValuation(snapshot, [], [first, second], at, undefined, undefined, [idle]);
  assert.equal(value.navUsd, "80");
  assert.equal(value.heldAtVenuesUsd, "80");
  assert.equal(value.collateralUsd, "75");
  for (const rows of [[idle, idle], [idle, { ...idle, account: "again" }], [{ ...idle, owner: "vault" }],
    [{ ...idle, account: first.account }], [{ ...idle, account: "second" }], [{ ...idle, owner: "elsewhere" }]]) {
    assert.throws(() => calculateTreasuryValuation(snapshot, [], [first, second], at, undefined, undefined, rows), /margin account/);
  }
});

test("unsubstantiated, stale, future and inconsistent idle evidence cannot manufacture a portfolio", () => {
  const at = 1796385600000;
  const snapshot = { vaults: [{ index: 0, address: "vault" }], slot: 123 };
  const idle = { venue: "phoenix" as const, owner: "vault", account: "trader", amount: "50000000", valueUsd: "50", slot: 123, observedAt: at };
  for (const invalid of [{ slot: 122 }, { slot: Number.NaN }, { observedAt: at - 60_001 }, { observedAt: at + 1 },
    { amount: "0" }, { valueUsd: "-50" }, { valueUsd: "50.0000001" }, { amount: "0", valueUsd: "-0.0000001" }, { amount: "-1" }]) {
    assert.throws(() => calculateTreasuryValuation(snapshot, [], [], at, undefined, undefined, [{ ...idle, ...invalid }]));
  }
});

test("treasury exposure uses net equity with vault holdings, venue-only collateral and underwater legs", () => {
  const snapshot = { vaults: [{ index: 0, address: "vault" }] };
  const at = 1796385600000;
  const sol = { ...balance("SOL", "2", "50"), valueUsd: "999" };
  const leg = { ...position("SOL", "short", "125"), equityUsd: "25" };
  const value = calculateTreasuryValuation(snapshot, [sol], [leg], at);
  assert.equal(value.navUsd, "125");
  assert.equal(value.exposure[0]!.navSharePct, "-20");
  assert.equal(calculateTreasuryValuation(snapshot, [], [leg], at).exposure[0]!.navSharePct, "-500");
  assert.equal(calculateTreasuryValuation(snapshot, [sol], [{ ...leg, equityUsd: "-4" }], at).navUsd, "96");
  assert.equal(calculateTreasuryValuation(snapshot, [], [], at).navUsd, "0");
  assert.throws(() => calculateTreasuryValuation(snapshot, [sol], [leg], at + 60_000));
  assert.throws(() => calculateTreasuryValuation(snapshot, [sol], [{ ...leg, owner: "other" }], at));
  assert.throws(() => calculateTreasuryValuation(snapshot, [{ ...sol, vaultIndex: 1 }], [], at));
});

test("valuation table: native units, staked assets, large balances, zero and stale price provenance", () => {
  for (const [amount, decimals, price, expected] of [
    ["1234567890", 9, "138.2", "170.617282398"],
    ["2", 0, "165.84", "331.68"],
    ["18446744073709551615", 6, "1.000001", "18446762520453.625324551615"],
    ["0", 9, "138.2", "0"], ["15", 0, "0", "0"],
  ] as const) assert.equal(balance("SOL", amount, price, decimals).valueUsd, expected);
  const input = balance("SOL", "1", "100");
  input.price!.stale = true;
  input.valueUsd = "999";
  input.sharePct = "50";
  input.liquidityAdjustedUsd = "10";
  const result = valueBalance(input);
  assert.equal(result.valueUsd, "100");
  assert.deepEqual(result.price, input.price);
  assert.equal(result.price!.stale, true);
  assert.ok(!("sharePct" in result));
  assert.ok(!("liquidityAdjustedUsd" in result));
  assert.equal(input.valueUsd, "999");
});

test("NAV table: vault holdings plus venue equity, including losses; no position notional added", () => {
  const vault = balance("USDC", "1000", "1");
  const equity: ValuedBalance = { ...balance("USDC", "28", "1"), holder: "jupiter" };
  for (const [inputs, expected] of [
    [[], "0"], [[vault], "1000"], [[vault, equity], "1028"],
    [[vault, { ...equity, valueUsd: "-5.5" }], "994.5"],
  ] as const) assert.equal(calculateNav(inputs), expected);
  const exposure = calculateExposure([vault, equity], [position("SOL", "long", "250")]);
  assert.equal(exposure.find((row) => row.asset === "SOL")!.perpUsd, "250");
  assert.equal(calculateNav([vault, equity]), "1028");
});

test("SOL beta map merges staking mints by USD return beta without applying redemption twice", () => {
  const holdings = [balance("SOL", "1", "100"), balance("staked-mint", "2", "120"), balance("USDC", "660", "1")];
  const betaMap = { "staked-mint": { asset: "SOL", beta: "1" } };
  assert.deepEqual(calculateExposure(holdings, [position("SOL", "short", "170")], betaMap), [
    { asset: "SOL", spotUsd: "340", perpUsd: "-170", netUsd: "170", grossUsd: "510", navSharePct: "17" },
    { asset: "USDC", spotUsd: "660", perpUsd: "0", netUsd: "660", grossUsd: "660", navSharePct: "66" },
  ]);
  assert.equal(calculateNav(holdings), "1000");
  assert.equal(calculateExposure(holdings, [], { "staked-mint": { asset: "SOL", beta: "0.8" } })[0]!.spotUsd, "292");
  assert.equal(calculateExposure(holdings, [], { "staked-mint": { asset: "SOL", beta: "0" } })[0]!.spotUsd, "100");
});

test("gross and signed net exposure table: full hedge, overhedge, offsetting perps and shorts", () => {
  const spot = [balance("SOL", "10", "100")];
  for (const [positions, perpUsd, netUsd, grossUsd, share] of [
    [[], "0", "1000", "1000", "100"],
    [[position("SOL", "short", "1000")], "-1000", "0", "2000", "0"],
    [[position("SOL", "short", "1500")], "-1500", "-500", "2500", "-50"],
    [[position("SOL", "long", "500"), position("SOL", "short", "500")], "0", "1000", "2000", "100"],
    [[position("SOL", "long", "250")], "250", "1250", "1250", "125"],
  ] as const) assert.deepEqual(calculateExposure(spot, positions), [{ asset: "SOL", spotUsd: "1000", perpUsd, netUsd, grossUsd, navSharePct: share }]);
  const short = calculateExposure([balance("USDC", "300", "1")], [position("BTC", "short", "1")], {}, { places: 4, rounding: "floor" });
  assert.deepEqual(short[0], { asset: "BTC", spotUsd: "0", perpUsd: "-1", netUsd: "-1", grossUsd: "1", navSharePct: "-0.3334" });
  assert.deepEqual(calculateExposure([], []), []);
});

test("mint identity prevents symbol spoofing; inherited mappings do not apply", () => {
  const fake = { ...balance("unrelated-mint", "1", "10"), asset: { mint: "unrelated-mint", symbol: "SOL", decimals: 0 } };
  assert.equal(calculateExposure([fake], [position("SOL", "short", "10")])[1]!.asset, "unrelated-mint");
  const inherited = Object.create({ "unrelated-mint": { asset: "SOL", beta: "1" } }) as Record<string, { asset: string; beta: string }>;
  assert.equal(calculateExposure([fake], [], inherited)[0]!.asset, "unrelated-mint");
});

test("pending requests do not alter a position's supplied filled exposure or count collateral twice", () => {
  const holdings = [balance("SOL", "10", "100")];
  const filled = position("SOL", "short", "500");
  const pending: PerpPosition = { ...filled, pending: { state: "pending", request: "request", expiresAt: 1796385645000 } };
  assert.deepEqual(calculateExposure(holdings, [pending]), calculateExposure(holdings, [filled]));
});

test("missing or invalid valuations and undefined NAV shares fail explicitly", () => {
  const valued = balance("SOL", "1", "100");
  const { price: _price, ...noPrice } = valued;
  const unpriced = valueBalance(noPrice);
  assert.equal(unpriced.valueUsd, undefined);
  assert.throws(() => calculateNav([unpriced]), /Missing valuation/);
  assert.throws(() => calculateExposure([unpriced], []), /Missing valuation/);
  assert.throws(() => balance("SOL", "1", "-1"), /negative/);
  assert.throws(() => calculateExposure([balance("SOL", "0", "1")], []), /positive NAV/);
  assert.throws(() => calculateExposure([{ ...valued, valueUsd: "-1" }], []), /positive NAV/);
  assert.throws(() => calculateExposure([valued], [], { SOL: { asset: "SOL", beta: "-1" } }), /beta/);
  assert.throws(() => calculateExposure([valued], [position("SOL", "long", "-1")]), /negative/);
});
