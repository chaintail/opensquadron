import { test } from "node:test";
import assert from "node:assert/strict";
import type { Quote } from "./prices.ts";
import { PRICE_FRESH_MS, priceAge, comparePriceExpiry, outdated, assetName, balanceReadings, basisPoints, comparePrice, parseComposite, positive, priceKey, quote } from "./prices.ts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../live/tokens.ts";
import { createFixtureData } from "../fixture/index.ts";

const now = 1_800_000_000_000;
const reading = (source: Quote["source"], value: string, age = 0): Quote => ({
  source, value, observedAt: now, sourceAt: now - age, stale: false,
});
const packet = (quotes: Quote[], limitBps = 100) => parseComposite({
  ...quotes[0], readings: quotes, disagreement: { limitBps, bps: 0, marked: false, compared: [] },
});
const cmc = reading("cmc", "100");
const other = reading("jupiter", "99.3");

test("a three-source range catches divergence on opposite sides of the reference", () => {
  const oracle = { ...reading("pyth", "100.7"), slot: 123 };
  const result = comparePrice("SOL", { composite: packet([cmc, other]), oracle }, now);
  assert.equal(result.bps, 140);
  assert.equal(result.status, "gap");
  assert.equal(result.low?.source, "jupiter");
  assert.equal(result.high?.source, "pyth");
  assert.equal(result.reference?.source, "cmc");
  assert.equal(result.oracle?.slot, 123);
  assert.equal(result.referenceIsFallback, true);
  assert.equal(basisPoints(result.bps!), "1.4%");
});

test("the exact 1% edge is within tolerance, one unit beyond it is a warning", () => {
  const status = (value: string, limit = 100) => comparePrice("SOL", { primary: cmc, composite: packet([cmc, reading("jupiter", value)], limit) }, now);
  assert.equal(status("101").status, "compared");
  assert.equal(status("101.00000000000000000000000001").bps, 101);
  assert.equal(status("101.00000000000000000000000001").status, "gap");
  assert.equal(status("100.99", 75).status, "gap");
  assert.equal(status("101.01", 1000).status, "gap");
  assert.equal(basisPoints(75), "0.75%");
  assert.equal(basisPoints(100), "1%");
});

test("an extreme ratio cannot overflow the UI or erase disagreement", () => {
  const low = reading("jupiter", "0." + "0".repeat(180) + "1");
  const result = comparePrice("SOL", { primary: low, observed: [reading("chain", "9".repeat(180))] }, now);
  assert.equal(result.bps, Number.MAX_SAFE_INTEGER);
  assert.match(basisPoints(result.bps!), /^≥/);
  assert.equal(result.status, "gap");
  for (const invalid of [1.23, "NaN", "1e3", "-1", "0", "0.000", "0x01", "9".repeat(257)]) assert.equal(positive(invalid), false);
});

test("future, stale, explicitly cached and non-positive readings never narrow a comparison", () => {
  for (const old of [reading("pyth", "101", -1), { ...other, observedAt: now + 1 }, { ...other, stale: true },
    reading("pyth", "101", 60_001), reading("jupiter", "99", 60_001), reading("chain", "0")]) {
    const result = comparePrice("SOL", { primary: cmc, composite: packet([cmc, old]) }, now);
    assert.equal(result.status, "single");
    assert.equal(result.bps, null);
  }
  assert.equal(comparePrice("SOL", { primary: cmc, maxAgeMs: 60_000 }, now + 60_001).status, "stale");
  assert.equal(comparePrice("SOL", { primary: cmc }, now + 60_001).status, "single");
  assert.equal(comparePrice("SOL", {}, now).status, "missing");
  assert.equal(comparePrice("SOL", { primary: { ...other, value: "0" } }, now).invalid, true);
});

test("one provider cannot count more than once and a bad composite cannot erase an existing quote", () => {
  const duplicate = packet([cmc, reading("cmc", "80")]);
  const result = comparePrice("SOL", { primary: cmc, composite: duplicate }, now);
  assert.equal(result.status, "single");
  assert.equal(result.invalid, true);
  assert.equal(result.reference?.value, cmc.value);
  assert.equal(result.referenceIsFallback, false);
  assert.equal(parseComposite({ readings: null }).invalid, true);
  assert.equal(parseComposite({ ...cmc, readings: [other], disagreement: { limitBps: 100 } }).reference, null);
});

test("only valid mint identities get names and queries, with native SOL distinguished from the wrapped mint", () => {
  const unknown = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  assert.equal(assetName({ mint: "SOL", decimals: 9 }), "SOL");
  assert.equal(assetName({ mint: WRAPPED_SOL_MINT, decimals: 9 }), "WSOL");
  assert.notEqual(assetName({ mint: unknown, decimals: 6 }), "USDC");
  assert.notEqual(assetName({ mint: VERIFIED_USDC_MINT, decimals: 9 }), "USDC");
  for (const alias of ["USDC", "BTC", "sol", "11111111111111111111111111111111", "__proto__", "constructor"]) assert.equal(priceKey(alias), false);
  const original = createFixtureData().overview.balances[0]!;
  const rows = balanceReadings([
    { ...original, asset: { mint: VERIFIED_USDC_MINT, decimals: 6, symbol: "USDC" }, price: cmc },
    { ...original, asset: { mint: unknown, decimals: 6, symbol: "USDC" }, price: other },
  ]);
  assert.deepEqual(rows[unknown], [other]);
  assert.deepEqual(rows[VERIFIED_USDC_MINT], [cmc]);
});

test("no endpoint or extra payload escapes validation", () => {
  assert.deepEqual(quote({ ...cmc, endpoint: "https://invalid.invalid/path?test=redact", extra: "ignore" }), cmc);
  for (const bad of [null, { ...cmc, observedAt: -1 }, { ...cmc, source: "unknown" }, { ...cmc, slot: 1.5 }, { ...cmc, stale: 1 }]) assert.equal(quote(bad), null);
});

test("price freshness follows each source through the exact boundary and never extends a stricter limit", () => {
  for (const source of ["cmc", "coingecko", "dexscreener", "chain", "pyth", "jupiter", "percolator", "phoenix"] as const) {
    const max = source === "cmc" || source === "coingecko" || source === "dexscreener" ? 120_000 : 60_000;
    assert.equal(PRICE_FRESH_MS[source], max);
    const q = reading(source, "1", max);
    assert.equal(outdated(q, now), false);
    assert.equal(outdated(q, now + 1), true);
    assert.equal(outdated(q, now + 1, max * 2), true);
    assert.equal(outdated(q, now, max - 1), true);
    assert.equal(outdated({ ...q, observedAt: now - max - 1, sourceAt: now }, now), true);
    assert.equal(outdated({ ...q, stale: true }, now), true);
    assert.equal(priceAge({ ...q, sourceAt: now + 1 }, now).invalid, true);
    assert.equal(priceAge({ ...q, observedAt: now + 1 }, now).invalid, true);
    assert.equal(priceAge({ ...q, observedAt: now - max, sourceAt: now }, now).elapsedMs, max);
    assert.equal(outdated(q, now, NaN), true);
  }
});

test("a single chip cannot hide an invalid clock or short-lived quote under a slower feed", () => {
  const fast = reading("pyth", "1", 60_001);
  const slow = reading("cmc", "1", 110_000);
  const bad = { ...slow, observedAt: now + 1 };
  const stale = { ...slow, stale: true };
  const sorted = [slow, stale, fast, bad].sort((a, b) => comparePriceExpiry(a, b, now));
  assert.deepEqual(sorted, [bad, stale, fast, slow]);
  const late = { ...fast, observedAt: now - 60_002, sourceAt: now };
  assert.ok(comparePriceExpiry(late, fast, now) < 0);
});
