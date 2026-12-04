import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecodedAction, Exact, Finding, PoolLiquidity, Reading } from "@opensquadron/contracts";
import { FindingSchema } from "@opensquadron/contracts";
import { createCompositeMarket } from "@opensquadron/market";
import type { MarketSource } from "@opensquadron/market";
import {
  DEFAULT_TOLERANCE_BPS, TOLERANCE_PRESETS_BPS, checkMarket, checkPerpLimit, checkPoolDepth, checkProviderSpread, checkSwapMinimum,
} from "@opensquadron/intel";

// Fixed inputs only: no network, keys or current-clock reads.
const now = 1_796_385_600_000;
const maxAgeMs = 120_000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";
const SOL_USDC_POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const opts = { now, maxAgeMs };

const sol = { mint: "SOL" as const, symbol: "SOL", decimals: 9 };
const usdc = { mint: USDC, symbol: "USDC", decimals: 6 };

function price(value: Exact, patch: Partial<Reading<Exact>> = {}): Reading<Exact> {
  return { value, source: "cmc", observedAt: now - 8_000, sourceAt: now - 9_000, stale: false, endpoint: "/v2/cryptocurrency/quotes/latest", ...patch };
}
function swap(minBuyAmount: Exact, sellAmount: Exact = "1"): Extract<DecodedAction, { kind: "swap" }> {
  return { kind: "swap", sell: sol, buy: usdc, sellAmount, minBuyAmount, route: "Orca" };
}
const prices = { SOL: price("130"), [USDC]: price("1") };
const pool = (reserveUsd: Exact, patch: Partial<PoolLiquidity> = {}): PoolLiquidity => ({
  pool: SOL_USDC_POOL, dex: "Orca", baseMint: WSOL, quoteMint: USDC, reserveUsd, volume24hUsd: "9000000",
  source: "coingecko", observedAt: now - 12_000, ...patch,
});
function valid(f: Finding): Finding {
  assert.deepEqual(FindingSchema.parse(f), f);
  return f;
}

test("a minimum 1.9% under the reference with tolerance 0.5% is a stop", () => {
  const f = valid(checkSwapMinimum(swap("127.53"), prices, { ...opts, toleranceBps: 50 }));
  assert.equal(f.verdict, "stop");
  assert.equal(f.code, "PRICE_TOLERANCE_EXCEEDED");
  assert.equal(f.inputs.underReferencePct, "1.9");
  assert.equal(f.inputs.referenceMinBuyAmount, "130");
  assert.equal(f.inputs.tolerancePct, "0.5");
});

test("a minimum 0.1% under the reference with tolerance 0.5% passes", () => {
  const f = valid(checkSwapMinimum(swap("129.87"), prices, { ...opts, toleranceBps: 50 }));
  assert.equal(f.verdict, "pass");
  assert.equal(f.code, undefined);
  assert.equal(f.inputs.underReferencePct, "0.1");
});

test("tolerance edge: equal passes, one digit under stops", () => {
  assert.equal(checkSwapMinimum(swap("129.35"), prices, opts).verdict, "pass");
  assert.equal(checkSwapMinimum(swap("129.349999"), prices, opts).verdict, "stop");
  assert.equal(DEFAULT_TOLERANCE_BPS, 50);
});

test("each preset tolerance moves the line", () => {
  assert.deepEqual([...TOLERANCE_PRESETS_BPS], [25, 50, 100, 200]);
  const m = swap("127.53");
  assert.deepEqual(TOLERANCE_PRESETS_BPS.map((toleranceBps) => checkSwapMinimum(m, prices, { ...opts, toleranceBps }).verdict),
    ["stop", "stop", "stop", "pass"]);
});

test("a minimum above the reference passes and the gap is negative", () => {
  const f = checkSwapMinimum(swap("131"), prices, opts);
  assert.equal(f.verdict, "pass");
  assert.equal(f.inputs.underReferencePct, "-0.7692");
});

test("exact decimals: no float drift on small prices", () => {
  const p = { SOL: price("0.1"), [USDC]: price("0.3") };
  // 3 SOL at 0.1 is worth 0.3, so one unit of a 0.3 asset is the reference.
  assert.equal(checkSwapMinimum(swap("1", "3"), p, opts).verdict, "pass");
  assert.equal(checkSwapMinimum(swap("0.994999", "3"), p, opts).verdict, "stop");
});

test("missing, stale, zero or future prices are a review, never a pass", () => {
  for (const [name, p] of Object.entries({
    missing: { SOL: prices.SOL },
    staleBit: { ...prices, SOL: price("130", { stale: true }) },
    old: { ...prices, [USDC]: price("1", { observedAt: now - 500_000, sourceAt: now - 500_000 }) },
    zero: { ...prices, SOL: price("0") },
    future: { ...prices, SOL: price("130", { observedAt: now + 1 }) },
  })) {
    const f = valid(checkSwapMinimum(swap("1"), p, opts));
    assert.equal(f.verdict, "review", name);
    assert.equal(f.code, "DATA_STALE", name);
  }
});

test("invalid inputs throw instead of guessing", () => {
  assert.throws(() => checkSwapMinimum(swap("127.53"), prices, { ...opts, toleranceBps: 0.5 }), RangeError);
  assert.throws(() => checkSwapMinimum(swap("127.53"), prices, { ...opts, toleranceBps: 10_001 }), RangeError);
  assert.throws(() => checkSwapMinimum(swap("1e3"), prices, opts), RangeError);
  assert.throws(() => checkSwapMinimum(swap("-1"), prices, opts), RangeError);
  assert.throws(() => checkSwapMinimum(swap("1"), prices, { now: -1, maxAgeMs }), RangeError);
});

const perp = (side: "long" | "short", limitPrice: Exact, kind: "perp.open" | "perp.close" = "perp.open"): Extract<DecodedAction, { kind: "perp.open" }> =>
  ({ kind, venue: "phoenix", market: "SOL-PERP", side, sizeBase: "10", limitPrice, settle: "sync", account: USDC } as never);

test("perp limit: adverse side beyond tolerance stops, favourable side passes", () => {
  const ref = price("130");
  assert.equal(checkPerpLimit(perp("long", "130.65"), ref, opts).verdict, "pass"); // exactly 0.5% over
  assert.equal(checkPerpLimit(perp("long", "130.66"), ref, opts).verdict, "stop");
  assert.equal(checkPerpLimit(perp("long", "120"), ref, opts).verdict, "pass");
  assert.equal(checkPerpLimit(perp("short", "129.35"), ref, opts).verdict, "pass");
  assert.equal(checkPerpLimit(perp("short", "129.34"), ref, opts).verdict, "stop");
  assert.equal(checkPerpLimit(perp("short", "140"), ref, opts).verdict, "pass");
  // Closing a long sells; closing a short buys.
  assert.equal(checkPerpLimit(perp("long", "129.34", "perp.close"), ref, opts).verdict, "stop");
  assert.equal(checkPerpLimit(perp("short", "130.66", "perp.close"), ref, opts).verdict, "stop");
  assert.equal(checkPerpLimit(perp("short", "129.34", "perp.close"), ref, opts).verdict, "pass");
  const f = valid(checkPerpLimit(perp("long", "132.6"), ref, opts));
  assert.equal(f.code, "PRICE_TOLERANCE_EXCEEDED");
  assert.equal(f.inputs.adversePct, "2");
});

test("perp limit without a fresh reference is a review", () => {
  assert.equal(checkPerpLimit(perp("long", "130"), undefined, opts).verdict, "review");
  assert.equal(checkPerpLimit(perp("long", "130"), price("130", { stale: true }), opts).code, "DATA_STALE");
});

test("pool depth: a small trade passes, one above 1% of the pool is a review", () => {
  const small = valid(checkPoolDepth(swap("129.87", "0.1"), prices.SOL, [pool("4210000")], opts));
  assert.equal(small.verdict, "pass");
  assert.equal(small.inputs.reserveUsd, "4210000");
  assert.equal(small.inputs.tradeSharePct, "0.0004"); // 0.000309..., rounded up
  const large = valid(checkPoolDepth(swap("1", "800"), prices.SOL, [pool("4210000")], opts));
  assert.equal(large.verdict, "review");
  assert.equal(large.inputs.tradeSharePct, "2.4704");
  assert.equal(large.code, undefined);
  // Exactly 1% passes.
  assert.equal(checkPoolDepth(swap("1", "1"), prices.SOL, [pool("13000")], opts).verdict, "pass");
  assert.equal(checkPoolDepth(swap("1", "1"), prices.SOL, [pool("12999.99")], opts).verdict, "review");
});

test("pool depth uses the deepest fresh pool of the pair and matches either mint order", () => {
  const f = checkPoolDepth(swap("1", "100"), prices.SOL, [
    pool("100000", { pool: "shallow" }),
    pool("9000000", { pool: "deep", baseMint: USDC, quoteMint: WSOL }),
    pool("90000000", { pool: "other pair", baseMint: USDC, quoteMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" }),
    pool("90000000", { pool: "old", observedAt: now - 900_000 }),
  ], opts);
  assert.equal(f.inputs.pool, "deep");
  assert.equal(f.verdict, "pass");
});

test("pool depth missing or stale is a review with DATA_STALE", () => {
  assert.equal(checkPoolDepth(swap("1"), prices.SOL, [], opts).inputs.reason, "noPool");
  const stale = checkPoolDepth(swap("1"), prices.SOL, [pool("1000000", { observedAt: now - 900_000 })], opts);
  assert.equal(stale.inputs.reason, "stale");
  assert.equal(stale.code, "DATA_STALE");
  assert.equal(checkPoolDepth(swap("1"), prices.SOL, [pool("0")], opts).inputs.reason, "zero");
});

// Two providers through the real composite reader, 2% apart.
function provider(id: MarketSource["id"], sol: Exact, usd: Exact, source: Reading<Exact>["source"]): MarketSource {
  return { id, prices: async (mints) => Object.fromEntries(mints.map((m) => [m,
    { value: m === "SOL" ? sol : usd, source, observedAt: now - 5_000, sourceAt: now - 6_000, stale: false, endpoint: `/${id}/price` }])) };
}
async function composite(secondSol: Exact) {
  const market = createCompositeMarket({ providers: [provider("cmc", "130", "1", "cmc"), provider("coingecko", secondSol, "1", "coingecko")], now: () => now });
  return market.prices(["SOL", USDC]);
}

test("provider spread: 2% apart is a review, 0.5% apart passes", async () => {
  const wide = valid(checkProviderSpread([{ label: "SOL", reading: (await composite("132.6"))["SOL"] }, { label: "USDC", reading: (await composite("132.6"))[USDC] }], opts));
  assert.equal(wide.verdict, "review");
  assert.equal(wide.code, "PROVIDER_SPREAD_HIGH");
  assert.equal(wide.inputs.widestBps, "200");
  assert.equal(wide.sources.length, 4);
  const near = checkProviderSpread([{ label: "SOL", reading: (await composite("130.65"))["SOL"] }], opts);
  assert.equal(near.verdict, "pass");
  assert.equal(near.inputs.widestBps, "50");
  assert.equal(checkProviderSpread([{ label: "SOL", reading: (await composite("132.6"))["SOL"] }], { ...opts, maxProviderSpreadBps: 200 }).verdict, "pass");
});

test("provider spread with a single provider cannot be compared and is a review", () => {
  const f = checkProviderSpread([{ label: "SOL", reading: price("130") }], opts);
  assert.equal(f.verdict, "review");
  assert.equal(f.code, "DATA_STALE");
  assert.deepEqual(f.sources.map((s) => s.source), ["cmc"]);
});

test("checkMarket runs the three swap checks and the two perp checks over composite readings", async () => {
  const p = await composite("130.1");
  const stop = checkMarket({ ...opts, actions: [swap("127.53")], prices: p, pools: [pool("4210000")] }).map(valid);
  assert.deepEqual(stop.map((f) => [f.check, f.verdict]), [["market.swapMinimum", "stop"], ["market.poolDepth", "pass"], ["market.providerSpread", "pass"]]);
  const pass = checkMarket({ ...opts, actions: [swap("129.87")], prices: p, pools: [pool("4210000")] }).map(valid);
  assert.deepEqual(pass.map((f) => f.verdict), ["pass", "pass", "pass"]);
  const perps = checkMarket({ ...opts, actions: [perp("long", "130.2")], prices: {}, perpReferences: { "SOL-PERP": p["SOL"]! } }).map(valid);
  assert.deepEqual(perps.map((f) => [f.check, f.verdict]), [["market.perpLimit", "pass"], ["market.providerSpread", "pass"]]);
  assert.deepEqual(checkMarket({ ...opts, actions: [{ kind: "memo", detail: "x" }], prices: p }), []);
});

test("findings keep every provider reading with its endpoint and age, and carry no composite extras", async () => {
  const p = await composite("130.1");
  const f = checkMarket({ ...opts, actions: [swap("129.87")], prices: p })[0]!;
  assert.deepEqual(f.sources.map((s) => [s.source, s.endpoint]), [["cmc", "/cmc/price"], ["coingecko", "/coingecko/price"], ["cmc", "/cmc/price"], ["coingecko", "/coingecko/price"]]);
  for (const s of f.sources) assert.deepEqual(Object.keys(s).sort(), ["endpoint", "observedAt", "source", "sourceAt", "stale", "value"]);
});
