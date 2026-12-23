import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CallLogEntrySchema, ReadingExactSchema } from "@opensquadron/contracts";
import type { Exact, MarketData, Reading } from "@opensquadron/contracts";
import { createCallLog, createCoinMarketCap, createCompositeMarket, gapBpsRoundUp } from "@opensquadron/market";
import type { MarketSource } from "@opensquadron/market";

const AT = 1796385600000;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");

function clock(start = AT) {
  let t = start;
  return { now: () => t, set: (v: number) => { t = v; }, advance: (d: number) => { t += d; } };
}

function stub(id: "cmc" | "keyless", price: Exact, sourceAt: number, state: { calls: number; fail: boolean; at: () => number }): MarketSource {
  return {
    id,
    async prices() {
      state.calls += 1;
      if (state.fail) throw new Error("provider down");
      const r: Reading<Exact> = { value: price, source: id === "cmc" ? "cmc" : "jupiter", observedAt: state.at(), sourceAt, stale: false, endpoint: `https://${id}.test/price` };
      return { SOL: r };
    },
  };
}

test("gap in basis points is exact and rounds up", () => {
  assert.equal(gapBpsRoundUp("100", "102"), 200);
  assert.equal(gapBpsRoundUp("100", "98"), 200);
  assert.equal(gapBpsRoundUp("100", "100.000000000000000001"), 1);
  assert.equal(gapBpsRoundUp("0.000000234567890123456789", "0.000000234567890123456789"), 0);
  assert.equal(gapBpsRoundUp("1", "1.0001"), 1);
  assert.throws(() => gapBpsRoundUp("0", "1"));
});

test("two providers 2% apart raise the disagreement mark; 0.5% apart does not", async () => {
  const c = clock();
  const s = { calls: 0, fail: false, at: c.now };
  const wide = createCompositeMarket({ providers: [stub("cmc", "100", AT, s), stub("keyless", "102", AT, s)], now: c.now });
  const r = (await wide.prices(["SOL"])).SOL!;
  assert.equal(r.source, "cmc");
  assert.equal(r.value, "100");
  assert.equal(r.disagreement.bps, 200);
  assert.equal(r.disagreement.marked, true);
  assert.deepEqual(r.disagreement.compared, ["cmc", "jupiter"]);
  assert.equal(r.readings.length, 2);
  assert.equal(ReadingExactSchema.safeParse({ value: r.value, source: r.source, observedAt: r.observedAt, stale: r.stale, endpoint: r.endpoint }).success, true);

  const close = createCompositeMarket({ providers: [stub("cmc", "100", AT, s), stub("keyless", "100.5", AT, s)], now: c.now });
  const q = (await close.prices(["SOL"])).SOL!;
  assert.equal(q.disagreement.bps, 50);
  assert.equal(q.disagreement.marked, false);

  const tight = createCompositeMarket({ providers: [stub("cmc", "100", AT, s), stub("keyless", "100.5", AT, s)], now: c.now, disagreementBps: 40 });
  assert.equal((await tight.prices(["SOL"])).SOL!.disagreement.marked, true);
});

test("a reading past its age limit is stale, and a stale reading is not compared", async () => {
  const c = clock();
  const s = { calls: 0, fail: false, at: c.now };
  const m = createCompositeMarket({ providers: [stub("cmc", "100", AT - 121_000, s), stub("keyless", "102", AT, s)], now: c.now, maxAgeMs: 120_000 });
  const r = (await m.prices(["SOL"])).SOL!;
  const cmc = r.readings.find((x) => x.source === "cmc")!;
  assert.equal(cmc.stale, true);
  assert.equal(r.readings.find((x) => x.source === "jupiter")!.stale, false);
  // The reference falls to the fresh provider; one fresh reading cannot disagree with itself.
  assert.equal(r.source, "jupiter");
  assert.equal(r.stale, false);
  assert.equal(r.disagreement.bps, null);
  assert.equal(r.disagreement.marked, false);

  // Exactly at the limit is not past it; one millisecond later is.
  const edge = createCompositeMarket({ providers: [stub("cmc", "100", AT - 120_000, s)], now: c.now, maxAgeMs: 120_000 });
  assert.equal((await edge.prices(["SOL"])).SOL!.stale, false);
  c.advance(1);
  edge.clear();
  assert.equal((await edge.prices(["SOL"])).SOL!.stale, true);

  // A per-source limit overrides the default.
  const per = createCompositeMarket({ providers: [stub("cmc", "100", AT - 10_000, s)], now: c.now, maxAgeMs: 120_000, maxAgeBySourceMs: { cmc: 5_000 } });
  assert.equal((await per.prices(["SOL"])).SOL!.stale, true);
});

test("the cache serves within its ttl, asks again after it, and a provider that fails serves its last reading as stale", async () => {
  const c = clock();
  const s = { calls: 0, fail: false, at: c.now };
  const m = createCompositeMarket({ providers: [stub("cmc", "100", AT, s)], now: c.now, cacheTtlMs: 10_000, maxAgeMs: 600_000 });
  await m.prices(["SOL"]);
  c.advance(9_999);
  await m.prices(["SOL"]);
  assert.equal(s.calls, 1);
  c.advance(1);
  await m.prices(["SOL"]);
  assert.equal(s.calls, 2);
  s.fail = true;
  c.advance(10_000);
  const r = (await m.prices(["SOL"])).SOL!;
  assert.equal(s.calls, 3);
  assert.equal(r.stale, true);
  assert.equal(r.value, "100");
  const cold = createCompositeMarket({ providers: [stub("cmc", "100", AT, s)], now: c.now });
  await assert.rejects(cold.prices(["SOL"]), /Every provider failed/);
});

test("each call through the real adapter appears in the log with endpoint, status and latency", async () => {
  const c = clock();
  const log = createCallLog();
  const cmcFetch: typeof fetch = async (input) => {
    assert.equal(new URL(String(input)).pathname, "/v2/cryptocurrency/quotes/latest");
    c.advance(45);
    return new Response(fixture("cmc-quotes"));
  };
  const s = { calls: 0, fail: false, at: c.now };
  const cmc = createCoinMarketCap({ gate: JSON.parse(fixture("cmc-gate")), apiKey: "test-credential", fetch: cmcFetch, now: c.now, onCall: log.record });
  const m = createCompositeMarket({ providers: [stub("keyless", "102", AT, s), cmc], now: c.now, log });
  const r = (await m.prices(["SOL"])).SOL!;
  assert.equal(r.source, "cmc");
  assert.equal(r.value, "100.00");
  assert.equal(r.disagreement.bps, 200);
  assert.equal(r.disagreement.marked, true);

  const entries = m.log!.entries();
  assert.equal(entries.length, 1);
  const e = entries[0]!;
  assert.equal(CallLogEntrySchema.safeParse(e).success, true);
  assert.equal(e.status, 200);
  assert.equal(e.at, AT);
  assert.ok(e.latencyMs >= 45);
  assert.match(e.endpoint, /^https:\/\/pro-api\.coinmarketcap\.com\/v2\/cryptocurrency\/quotes\/latest\?/);
  assert.equal(JSON.stringify(entries).includes("test-credential"), false);

  const rows = log.endpoints();
  assert.deepEqual(rows.map((x) => [x.provider, x.endpoint, x.calls, x.failures]), [
    ["cmc", "https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest", 1, 0],
  ]);
  assert.ok(rows[0]!.lastLiveAt !== undefined);
});

test("a failed call is logged with its status; a refused call keeps the last live time", () => {
  const log = createCallLog();
  const endpoint = "https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest?id=5426";
  log.record({ provider: "cmc", endpoint: `${endpoint}&api_key=secret-value`, at: AT, status: 200, latencyMs: 12 });
  log.record({ provider: "cmc", endpoint, at: AT + 1012, status: 429, latencyMs: 12 });
  log.record({ provider: "cmc", endpoint, at: AT + 1024, status: 0, latencyMs: 12 });
  const e = log.entries();
  assert.deepEqual(e.map((x) => x.status), [200, 429, 0]);
  assert.equal(JSON.stringify(e).includes("secret-value"), false);
  const [row] = log.endpoints();
  assert.equal(row!.calls, 3);
  assert.equal(row!.failures, 2);
  assert.equal(row!.lastLiveAt, AT + 12);
  assert.equal(row!.last.status, 0);
});

test("pools merge by pool address in the pool order; global and token info fall through providers", async () => {
  const c = clock();
  const pool = (pool: string, source: "cmc" | "dexscreener", reserveUsd: string) => ({ pool, dex: "d", baseMint: "B", quoteMint: "Q", reserveUsd, volume24hUsd: "1", source, observedAt: AT });
  const dex: MarketSource = { id: "dexscreener", pools: async () => [pool("P1", "dexscreener", "10"), pool("P2", "dexscreener", "20")] };
  let globalCalls = 0;
  const cmc: MarketSource = {
    id: "cmc", prices: async () => ({}), pools: async () => [pool("P1", "cmc", "11"), pool("P3", "cmc", "30")],
    tokenInfo: async () => ({ marketCapUsd: "6", volume24hUsd: "7", flags: [] }),
    global: async () => { globalCalls += 1; return { marketCapUsd: "1", btcDominancePct: "50", observedAt: AT }; },
  };
  const m = createCompositeMarket({ providers: [cmc, dex], now: c.now });
  const pools = await m.pools("B");
  assert.deepEqual(pools.map((p) => [p.pool, p.source, p.reserveUsd]), [["P1", "dexscreener", "10"], ["P2", "dexscreener", "20"], ["P3", "cmc", "30"]]);
  assert.deepEqual(await m.tokenInfo("B"), { marketCapUsd: "6", volume24hUsd: "7", flags: [] });
  await m.global();
  await m.global();
  assert.equal(globalCalls, 1);
  const onlyDex = createCompositeMarket({ providers: [dex], now: c.now });
  await assert.rejects(onlyDex.global(), /No provider serves global metrics/);
});

test("a pools-only provider never hides that every price provider failed", async () => {
  const s = { calls: 0, fail: true, at: () => AT };
  const m = createCompositeMarket({ providers: [stub("keyless", "100", AT, s), { id: "dexscreener", pools: async () => [] }], now: () => AT });
  await assert.rejects(m.prices(["SOL"]), /Every provider failed for prices/);
});

// Keeps the adapter type honest: the composite reads any MarketData.
const _check: MarketSource = {} as MarketData;
void _check;
