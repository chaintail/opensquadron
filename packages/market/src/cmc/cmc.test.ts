import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { CallLogEntry, Reading } from "@opensquadron/contracts";
import { createCoinMarketCap } from "./index.ts";
import { decimal, parseWire } from "./wire.ts";
import { checkCoinMarketCap } from "./smoke.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TAIL = "DezXAZ8z7PnrnRJjz3wXBoRgixCaXj1pPB263";
const POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const AT = Date.parse("2026-12-04T12:00:01Z");
const QUOTES = "/v2/cryptocurrency/quotes/latest";
const MAP = "/v1/cryptocurrency/map";
const GLOBAL = "/v1/global-metrics/quotes/latest";
const FEAR = "/v3/fear-and-greed/latest";
const SPOTS = "/v4/dex/spot-pairs/latest";
const PAIRS = "/v4/dex/pairs/quotes/latest";
const INFO = "/v2/cryptocurrency/info";
function fixture(name: string): string { return readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"); }
function gate(tier = "event"): unknown { return JSON.parse(fixture(`${tier}-gate`)); }
const files: Record<string, string> = { [MAP]: "map", [INFO]: "info", [QUOTES]: "quotes", [GLOBAL]: "global", [FEAR]: "fear", [SPOTS]: "pairs", [PAIRS]: "pairs" };
function rig(tier = "event") {
  let at = AT;
  const calls: URL[] = [], readings: Reading<unknown>[] = [], logs: CallLogEntry[] = [];
  const failures = new Map<string, number | string>();
  const bodies = new Map<string, string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal(url.origin, "https://pro-api.coinmarketcap.com");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("X-CMC_PRO_API_KEY"), "test-key");
    assert.ok(init?.signal);
    const failure = failures.get(url.pathname);
    if (typeof failure === "string") throw new Error(failure);
    if (failure) return new Response("sensitive provider body", { status: failure });
    return new Response(bodies.get(url.pathname) ?? fixture(files[url.pathname]!));
  };
  const options = { gate: gate(tier), apiKey: "test-key", fetch: fetcher, now: () => at, onReading: (r: Reading<unknown>) => readings.push(r), onCall: (r: CallLogEntry) => logs.push(r) };
  return { options, provider: createCoinMarketCap(options), calls, readings, logs, failures, bodies, setTime: (value: number) => { at = value; } };
}

for (const tier of ["event", "reduced"]) test(`${tier} tier: exact prices, mint identities, global metrics and optional endpoints`, async () => {
  const r = rig(tier);
  const prices = await r.provider.prices(["SOL", SOL, USDC, TAIL, USDC]);
  assert.equal(prices.SOL?.value, "145.1234567890123456789");
  assert.equal(prices[SOL]?.value, prices.SOL?.value);
  assert.equal(prices[USDC]?.value, "1.000000000000000001");
  assert.equal(prices[TAIL]?.value, "0.000000234567890123456789");
  assert.equal(prices[USDC]?.source, "cmc");
  assert.equal(prices[USDC]?.observedAt, AT);
  assert.equal(prices[USDC]?.sourceAt, AT - 1000);
  assert.equal(prices[USDC]?.stale, false);
  const info = await r.provider.tokenInfo(USDC);
  assert.deepEqual(info, { marketCapUsd: "999999999999999999.1234", volume24hUsd: "98765.43210987654321", flags: [] });
  const global = await r.provider.global!();
  assert.equal(global.marketCapUsd, "1000000000000000.1234567");
  assert.equal(global.btcDominancePct, "57.123456789012345678");
  assert.equal(global.fearGreed, tier === "event" ? 40 : undefined);
  const pools = await r.provider.pools(USDC);
  assert.equal(pools.length, tier === "event" ? 1 : 0);
  if (pools[0]) assert.equal(pools[0].reserveUsd, "98765.43210987654321");
  if (tier === "reduced") assert.ok(r.calls.every((url) => ![INFO, FEAR, SPOTS, PAIRS].includes(url.pathname)));
  assert.equal(r.calls.some((url) => url.searchParams.has("symbol")), false);
});

test("403 retains last successful quote with original observation and stale mark, then recovers", async () => {
  const r = rig();
  const first = (await r.provider.prices(["SOL"])).SOL!;
  r.failures.set(QUOTES, 403);
  r.setTime(AT + 1000);
  assert.deepEqual((await r.provider.prices(["SOL"])).SOL, { ...first, stale: true });
  assert.equal(r.logs.at(-1)?.status, 403);
  assert.equal(r.logs.at(-1)?.lastLiveAt, AT);
  r.failures.delete(QUOTES);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, false);
  assert.equal(r.logs.at(-1)?.lastLiveAt, AT + 1000);
});

test("each endpoint retains its own good response on 403, exposing stale through Reading", async () => {
  const r = rig();
  await r.provider.prices([USDC]);
  await r.provider.global!();
  await r.provider.pools(USDC);
  for (const path of [INFO, QUOTES, GLOBAL, FEAR, SPOTS, PAIRS]) r.failures.set(path, 403);
  r.readings.length = 0;
  assert.equal((await r.provider.prices([USDC]))[USDC]?.stale, true);
  assert.equal((await r.provider.global!()).fearGreed, 40);
  assert.equal((await r.provider.pools(USDC)).length, 1);
  assert.equal(r.readings.length, 7);
  assert.ok(r.readings.every((reading) => reading.stale && reading.observedAt === AT));
});

test("stale mapping propagates even when quote refresh succeeds", async () => {
  const r = rig("reduced");
  await r.provider.prices([USDC]);
  r.failures.set(MAP, 403);
  assert.equal((await r.provider.prices([USDC]))[USDC]?.stale, true);
});

test("cold permission failure is explicit and errors never echo credentials or bodies", async () => {
  const r = rig();
  r.failures.set(QUOTES, 403);
  await assert.rejects(r.provider.prices(["SOL"]), { message: `CMC endpoint unavailable: ${QUOTES}` });
  assert.equal(r.logs.at(-1)?.lastLiveAt, undefined);
  r.failures.set(QUOTES, "test-key in transport error");
  await assert.rejects(r.provider.prices(["SOL"]), { message: `CMC endpoint unavailable: ${QUOTES}` });
  assert.equal(r.logs.at(-1)?.status, 0);
});

test("cache is isolated by query; failure for another mint never reuses a SOL response", async () => {
  const r = rig();
  await r.provider.prices(["SOL"]);
  r.failures.set(QUOTES, 403);
  await assert.rejects(r.provider.prices([USDC]));
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

for (const failure of [429, 500, "timeout"]) test(`last good response survives ${failure}`, async () => {
  const r = rig();
  await r.provider.prices(["SOL"]);
  r.failures.set(QUOTES, failure);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

test("invalid JSON, malformed money, API-level errors and missing data cannot overwrite cache", async () => {
  const r = rig();
  const first = (await r.provider.prices(["SOL"])).SOL!;
  for (const raw of ["{", fixture("quotes").replace("145.1234567890123456789", '"NaN"'), fixture("quotes").replace('"error_code": 0', '"error_code": 1006'), '{"status":{"error_code":0,"timestamp":"2026-12-04T12:00:00Z"}}']) {
    r.bodies.set(QUOTES, raw);
    assert.deepEqual((await r.provider.prices(["SOL"])).SOL, { ...first, stale: true });
  }
});

test("unavailable sentiment does not remove global metrics", async () => {
  const r = rig();
  r.failures.set(FEAR, 403);
  assert.equal((await r.provider.global!()).fearGreed, undefined);
  assert.equal(r.logs.at(-1)?.status, 403);
});

test("missing, reduced and expired gates never enable an unmeasured request", async () => {
  const r = rig();
  for (const value of [null, { gate: "G-M1", endpoints: [] }, { gate: "G-M1", expiresAt: "2026-12-03T00:00:00Z", endpoints: [{ path: QUOTES, status: 200 }] }]) {
    const p = createCoinMarketCap({ ...r.options, gate: value });
    if (value && "expiresAt" in value) await assert.rejects(p.prices(["SOL"]));
    else assert.deepEqual(await p.prices(["SOL"]), {});
    assert.equal(p.global, undefined);
  }
  assert.equal(r.calls.length, 0);
  assert.throws(() => createCoinMarketCap({ ...r.options, gate: { gate: "G-M2", endpoints: [] } }));
});

test("gate expiry reuses previous response marked stale, without making a call", async () => {
  const r = rig();
  const p = createCoinMarketCap({ ...r.options, gate: { gate: "G-M1", endpoints: [{ path: QUOTES, status: 200 }], expiresAt: "2026-12-04T12:01:00Z" } });
  await p.prices(["SOL"]);
  r.setTime(AT + 120_000);
  assert.equal((await p.prices(["SOL"])).SOL?.stale, true);
  assert.equal(r.calls.length, 1);
});

test("aged, missing and future source quote times are stale", async () => {
  const r = rig();
  r.setTime(AT + 120_000);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
  r.setTime(AT - 2000);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
  r.setTime(AT);
  r.bodies.set(QUOTES, fixture("quotes").replaceAll('"last_updated": "2026-12-04T12:00:00.000Z"', '"other_time": null'));
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

test("unknown and ambiguous mints never resolve by symbol", async () => {
  const r = rig("reduced");
  assert.deepEqual(await r.provider.prices(["11111111111111111111111111111111"]), {});
  const body = JSON.parse(fixture("map"));
  body.data.push({ ...body.data[1], id: 99999 });
  r.bodies.set(MAP, JSON.stringify(body));
  assert.equal((await r.provider.prices([USDC]))[USDC]?.stale, true);
  const cold = rig("reduced");
  cold.bodies.set(MAP, JSON.stringify(body));
  await assert.rejects(cold.provider.prices([USDC]), /CMC endpoint unavailable/);
});

test("known pairs work without discovery; unrelated pools never appear", async () => {
  const r = rig();
  const p = createCoinMarketCap({ ...r.options, pairs: [POOL], gate: { gate: "G-M1", endpoints: [{ path: PAIRS, status: 200 }] } });
  assert.equal((await p.pools(USDC)).length, 1);
  assert.deepEqual(await p.pools(TAIL), []);
  assert.ok(r.calls.every((url) => url.pathname === PAIRS));
});

test("unsupported history and invalid addresses make no calls", async () => {
  const r = rig();
  await assert.rejects(r.provider.history("SOL", "1D"), /not enabled/);
  await assert.rejects(r.provider.prices(["USDC"]), /Invalid Solana mint/);
  await assert.rejects(r.provider.pools("bad"), /Invalid Solana mint/);
  assert.deepEqual(await r.provider.prices([]), {});
  assert.equal(r.calls.length, 0);
});

test("returned values and observer callbacks cannot mutate cache", async () => {
  const r = rig();
  const p = createCoinMarketCap({ ...r.options, onReading: (reading) => { reading.value = {}; } });
  const first = await p.prices(["SOL"]);
  first.SOL!.value = "0";
  r.failures.set(QUOTES, 403);
  assert.equal((await p.prices(["SOL"])).SOL?.value, "145.1234567890123456789");
});

test("wire parsing preserves digits, expands notation, and rejects malformed numeric input", () => {
  assert.equal(decimal("2.34567890123456789e-7"), "0.000000234567890123456789");
  assert.equal(decimal("1.25e3"), "1250");
  assert.deepEqual(parseWire('{"value":999999999999999999.1234,"text":"123\\\"4"}'), { value: "999999999999999999.1234", text: '123"4' });
  for (const value of ["1e1001", "-1", "Infinity", "01", 1]) assert.throws(() => decimal(value));
  for (const raw of ['{1:2}', '{"x":01}', '{"x":NaN}']) assert.throws(() => parseWire(raw));
});

test("keyed check driver replays all enabled methods offline", async () => {
  const r = rig();
  await checkCoinMarketCap(r.provider, TAIL);
  assert.ok([INFO, QUOTES, GLOBAL, FEAR, SPOTS, PAIRS].every((path) => r.calls.some((call) => call.pathname === path)));
  r.failures.set(QUOTES, 403);
  await assert.rejects(checkCoinMarketCap(r.provider, TAIL), /incomplete or stale/);
});

test("V1 and V3 ID quote wire forms remain gated independently", async () => {
  for (const version of ["v1", "v3"]) {
    const r = rig("reduced");
    const path = `/${version}/cryptocurrency/quotes/latest`;
    const provider = createCoinMarketCap({ ...r.options, gate: { gate: "G-M1", endpoints: [{ path, status: 200 }] }, fetch: async (input) => {
      assert.equal(new URL(String(input)).pathname, path);
      return new Response(fixture("quotes"));
    } });
    assert.equal((await provider.prices(["SOL"])).SOL?.value, "145.1234567890123456789");
  }
});

test("mint map traverses pages before declaring an address absent", async () => {
  const r = rig("reduced");
  const starts: string[] = [];
  const provider = createCoinMarketCap({ ...r.options, fetch: async (input) => {
    const url = new URL(String(input));
    if (url.pathname === MAP) {
      starts.push(url.searchParams.get("start")!);
      if (url.searchParams.get("start") === "1") return new Response(JSON.stringify({ status: { error_code: 0, timestamp: "2026-12-04T12:00:00Z" }, data: Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, platform: null })) }));
      return new Response(fixture("map"));
    }
    return new Response(fixture("quotes"));
  } });
  assert.equal((await provider.prices([USDC]))[USDC]?.value, "1.000000000000000001");
  assert.deepEqual(starts, ["1", "5001"]);
});

test("alternate-chain contract metadata resolves only with an exact Solana match", async () => {
  const r = rig();
  r.bodies.set(INFO, JSON.stringify({ status: { error_code: 0, timestamp: "2026-12-04T12:00:00Z" }, data: { "3408": { id: 3408, platform: { id: 1027, token_address: "0xabcdef" }, contract_address: [{ contract_address: USDC, platform: { coin: "5426" } }] } } }));
  assert.equal((await r.provider.prices([USDC]))[USDC]?.value, "1.000000000000000001");
  assert.ok(r.calls.every((url) => url.pathname !== MAP));
});

test("global, sentiment and pool metadata use provider observation age", async () => {
  const r = rig();
  for (const name of ["global", "fear", "pairs"]) {
    const raw = fixture(name).replaceAll("2026-12-04T12:00:00.000Z", "2026-12-03T12:00:00.000Z");
    for (const [path, file] of Object.entries(files)) if (file === name) r.bodies.set(path, raw.replace('"timestamp": "2026-12-03T12:00:00.000Z"', '"timestamp": "2026-12-04T12:00:00.000Z"'));
  }
  await r.provider.global!();
  await r.provider.pools(USDC);
  assert.equal(r.readings.length, 5);
  assert.ok(r.readings.every((reading) => reading.stale));
});

test("invalid gate duplication, status, timing and key fail before any calls", () => {
  const r = rig();
  for (const endpoints of [[{ path: QUOTES, status: 200 }, { path: QUOTES, status: 403 }], [{ path: QUOTES, status: "200" }]]) {
    assert.throws(() => createCoinMarketCap({ ...r.options, gate: { gate: "G-M1", endpoints } }));
  }
  assert.throws(() => createCoinMarketCap({ ...r.options, maxAgeMs: -1 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, timeoutMs: 0 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, apiKey: "bad\nkey" }));
  assert.equal(r.calls.length, 0);
});
