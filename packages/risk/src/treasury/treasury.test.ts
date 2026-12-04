import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolLiquidity, ValuedBalance } from "@opensquadron/contracts";
import { compare } from "../exact/index.ts";
import { valueBalance } from "../nav/index.ts";
import {
  applyLiquidityAdjustment, calculateConcentration, calculateLiquidityAdjustedNav, calculateLiquidReserves,
  calculateLiquidityAdjustedUsd, calculateMaxSaleUsd, calculatePoolImpactBps, calculateRunwayMonths,
  tokenSideReserveUsd,
} from "./index.ts";

const TAIL = "TailMint111111111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";
const JSOL = "StakedSol1111111111111111111111111111111111";
const half = { places: 8, rounding: "halfEven" } as const;

function pool(reserveUsd: string, base = TAIL, quote = USDC): PoolLiquidity {
  return { pool: "Pool1", dex: "raydium", baseMint: base, quoteMint: quote, reserveUsd, volume24hUsd: "1000", source: "coingecko", observedAt: 1796385600000 };
}
function balance(mint: string, amount: string, price: string, decimals = 0, holder: ValuedBalance["holder"] = "vault"): ValuedBalance {
  return valueBalance({ holder, vaultIndex: 0, owner: "vault", asset: { mint, decimals }, amount,
    price: { value: price, source: "coingecko", observedAt: 1796385600000, stale: false } });
}

test("liquidity-adjusted value table (token side is half the pool reserve)", () => {
  for (const [value, reserve, expected] of [
    ["100", "2000", "90.9090909"],
    ["10", "1000000", "9.9998"],
    ["0", "1000", "0"],
    ["100", "0", "0"],
    ["1000", "2000", "500"],
  ] as const) assert.equal(calculateLiquidityAdjustedUsd(value, [pool(reserve)], TAIL), expected);
});

test("a holding that is 10% of pool reserves is valued below its mark value", () => {
  const mark = "100"; // 10% of a 1000 USD total reserve
  const adjusted = calculateLiquidityAdjustedUsd(mark, [pool("1000")], TAIL);
  assert.equal(compare(adjusted, mark), -1);
  assert.equal(adjusted, "83.33333333"); // 100 * 500 / 600 rounded down
  const rows = applyLiquidityAdjustment([balance(TAIL, "100", "1")], { [TAIL]: [pool("1000")] });
  assert.equal(rows[0]!.valueUsd, "100");
  assert.equal(rows[0]!.liquidityAdjustedUsd, "83.33333333");
});

test("adjusted value stays strictly below mark for every positive holding and never exceeds it", () => {
  for (const value of ["0.01", "1", "99.99", "100", "1000000"]) {
    for (const reserve of ["1", "1000", "99999999"]) {
      assert.equal(compare(calculateLiquidityAdjustedUsd(value, [pool(reserve)], TAIL), value), -1, `${value} in ${reserve}`);
    }
  }
});

test("pools: only pools holding the mint count, either side; split across pools equals one summed pool", () => {
  const pools = [pool("1000"), pool("3000", USDC, TAIL), pool("9999", SOL, USDC)];
  assert.equal(tokenSideReserveUsd(pools, TAIL), "2000");
  assert.equal(calculateLiquidityAdjustedUsd("400", pools, TAIL), calculateLiquidityAdjustedUsd("400", [pool("4000")], TAIL));
  assert.equal(tokenSideReserveUsd([], TAIL), "0");
  assert.throws(() => tokenSideReserveUsd([pool("-1")], TAIL), RangeError);
});

test("pool impact table, rounded up", () => {
  for (const [sale, reserve, expected] of [
    ["0", "2000", "0"],
    ["100", "2000", "909.091"],
    ["25", "2000", "243.9025"],
    ["100", "0", "10000"],
  ] as const) assert.equal(calculatePoolImpactBps(sale, [pool(reserve)], TAIL), expected);
});

test("max sale within the impact cap is the exact inverse, rounded down", () => {
  assert.equal(calculateMaxSaleUsd(500, [pool("2000")], TAIL), "52.63157894");
  assert.equal(calculateMaxSaleUsd(0, [pool("2000")], TAIL), "0");
  assert.equal(calculateMaxSaleUsd(100, [], TAIL), "0");
  assert.throws(() => calculateMaxSaleUsd(10000, [pool("2000")], TAIL), RangeError);
  assert.throws(() => calculateMaxSaleUsd(-1, [pool("2000")], TAIL), RangeError);
  assert.throws(() => calculateMaxSaleUsd(1.5, [pool("2000")], TAIL), RangeError);
  const cap = calculateMaxSaleUsd(500, [pool("2000")], TAIL);
  assert.ok(compare(calculatePoolImpactBps(cap, [pool("2000")], TAIL), "500") <= 0);
});

test("applyLiquidityAdjustment leaves unlisted, venue and unpriced rows alone and does not mutate input", () => {
  const rows: ValuedBalance[] = [
    balance(TAIL, "100", "1"), balance(USDC, "500", "1"), balance(TAIL, "100", "1", 0, "jupiter"),
    { holder: "vault", vaultIndex: 0, owner: "vault", asset: { mint: TAIL, decimals: 0 }, amount: "5", liquidityAdjustedUsd: "1" },
  ];
  const before = JSON.stringify(rows);
  const out = applyLiquidityAdjustment(rows, { [TAIL]: [pool("1000")] });
  assert.equal(JSON.stringify(rows), before);
  assert.equal(out[0]!.liquidityAdjustedUsd, "83.33333333");
  assert.equal(out[1]!.liquidityAdjustedUsd, undefined);
  assert.equal(out[2]!.liquidityAdjustedUsd, undefined);
  assert.equal(out[3]!.liquidityAdjustedUsd, undefined);
});

test("liquidity-adjusted NAV is below mark NAV when a thin holding is present", () => {
  const rows = applyLiquidityAdjustment([balance(TAIL, "100", "1"), balance(USDC, "900", "1")], { [TAIL]: [pool("1000")] });
  assert.equal(calculateLiquidityAdjustedNav(rows), "983.33333333");
  assert.equal(calculateLiquidityAdjustedNav([balance(USDC, "900", "1")]), "900");
});

test("runway table", () => {
  for (const [reserves, spend, expected] of [
    ["12000", "4000", "3"], ["10000", "3000", "3.33"], ["0", "100", "0"], ["100", "0", undefined], ["5", "7", "0.71"],
  ] as const) assert.equal(calculateRunwayMonths(reserves, spend, { places: 2, rounding: "floor" }), expected);
  assert.equal(calculateRunwayMonths("5", "7", { places: 2, rounding: "ceil" }), "0.72");
  assert.throws(() => calculateRunwayMonths("-1", "5", half), RangeError);
  assert.throws(() => calculateRunwayMonths("1", "-5", half), RangeError);
});

test("liquid reserves count only vault holdings in the listed mints", () => {
  const rows = [balance(USDC, "7000", "1", 0), balance(SOL, "10", "150"), balance(USDC, "9000", "1", 0, "jupiter")];
  assert.equal(calculateLiquidReserves(rows, [USDC]), "7000");
  assert.equal(calculateLiquidReserves(rows, []), "0");
  const unpriced: ValuedBalance = { holder: "vault", vaultIndex: 0, owner: "vault", asset: { mint: USDC, decimals: 0 }, amount: "1" };
  assert.throws(() => calculateLiquidReserves([unpriced], [USDC]), RangeError);
});

test("concentration: grouped by mapped asset, largest first, shares of NAV", () => {
  const rows = [balance(SOL, "10", "100"), balance(JSOL, "5", "120"), balance(USDC, "400", "1"), balance(TAIL, "0", "1")];
  const out = calculateConcentration(rows, half, { [JSOL]: { asset: SOL } });
  assert.deepEqual(out.map((r) => r.asset), [SOL, USDC, TAIL]);
  assert.deepEqual(out.map((r) => r.sharePct), ["80", "20", "0"]);
});
