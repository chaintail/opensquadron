import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureData } from "../../data/fixture/index.ts";
import { comparePrice } from "../../data/market/prices.ts";
import { parseSpend, solRate, valuationCoverage } from "./model.ts";

test("spend accepts dollars and cents only", () => {
  assert.equal(parseSpend("1900"), "1900");
  assert.equal(parseSpend("$1,900.50"), "1900.5");
  assert.equal(parseSpend("40.555"), null);
  assert.equal(parseSpend("4x0"), null);
  assert.equal(parseSpend("-5"), null);
  assert.equal(parseSpend("007"), null);
  assert.equal(parseSpend("1,,9"), null);
  assert.equal(parseSpend("1,90"), null);
});

test("an unpriced vault row and an expired quote are not current, even when another vault has a price", () => {
  const balances = createFixtureData().overview.balances;
  const base = balances[0]!;
  const now = base.price!.observedAt;
  const { price: _p, valueUsd: _v, ...unknown } = base;
  const coverage = valuationCoverage([...balances, unknown], now);
  assert.deepEqual([...coverage.missing], ["SOL"]);
  assert.equal(coverage.valued, true);
  assert.equal(coverage.old.size, 0);
  assert.equal(valuationCoverage(balances, now + 60_001).old.size, 2);
  assert.equal(valuationCoverage([{ ...unknown, amount: "0" }], now).missing.size, 0);
  const old = valuationCoverage([{ ...base, price: { ...base.price!, stale: true } }], now);
  assert.equal(old.missing.size, 0);
  assert.equal(old.old.has("SOL"), true);
});

test("a direct current quote is required for SOL units, without a gap", () => {
  const price = createFixtureData().prices.SOL!;
  const now = price.observedAt;
  const other = { ...price, value: "163", source: "coingecko" as const };
  const check = comparePrice("SOL", { primary: price }, now);
  assert.equal(solRate(price, check, now), price.value);
  assert.equal(solRate(price, check, now + 60_001), null);
  assert.equal(solRate(price, comparePrice("SOL", { primary: price, observed: [other] }, now), now), null);
  assert.equal(solRate(undefined, comparePrice("SOL", { observed: [other] }, now), now), null);
  assert.equal(solRate({ ...price, value: "0" }, check, now), null);
});

