import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { CallLogEntry, Reading } from "@opensquadron/contracts";
import { CMC_DEFAULT_DEX_SLUGS, CMC_EXCLUDED_ENDPOINTS, createCoinMarketCap } from "./index.ts";
import type { CoinMarketCapOptions } from "./index.ts";
import { decimal, parseWire } from "./wire.ts";
import { checkCoinMarketCap } from "./smoke.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TAIL = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const EXTRA_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const AT = Date.parse("2026-12-04T12:00:01Z");
const QUOTES_V3 = "/v3/cryptocurrency/quotes/latest";
const QUOTES_V2 = "/v2/cryptocurrency/quotes/latest";
const MAP = "/v1/cryptocurrency/map";
const GLOBAL = "/v1/global-metrics/quotes/latest";
const FEAR = "/v3/fear-and-greed/latest";
const SPOTS = "/v4/dex/spot-pairs/latest";
const PAIRS = "/v4/dex/pairs/quotes/latest";
const INFO = "/v2/cryptocurrency/info";

function fixture(name: string): string { return readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"); }
function gate(tier = "event"): unknown { return JSON.parse(fixture(`${tier}-gate`)); }
const files: Record<string, string> = {
  [MAP]: "map",
  [INFO]: "info",
  [QUOTES_V3]: "quotes-v3",
  [QUOTES_V2]: "quotes",
  [GLOBAL]: "global",
  [FEAR]: "fear",
  [SPOTS]: "pairs",
  [PAIRS]: "pairs",
};

function rig(tier = "event", overrides: Partial<CoinMarketCapOptions> = {}) {
  let at = AT;
  const calls: URL[] = [], readings: Reading<unknown>[] = [], logs: CallLogEntry[] = [], sleeps: number[] = [];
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
  const sleep = async (ms: number) => { sleeps.push(ms); at += ms; };
  const options: CoinMarketCapOptions = {
    gate: gate(tier),
    apiKey: "test-key",
    fetch: fetcher,
    now: () => at,
    sleep,
    onReading: (r: Reading<unknown>) => readings.push(r),
    onCall: (r: CallLogEntry) => logs.push(r),
    ...overrides,
  };
  return { options, provider: createCoinMarketCap(options), calls, readings, logs, sleeps, failures, bodies, setTime: (value: number) => { at = value; }, getTime: () => at };
}

for (const tier of ["event", "reduced"]) test(`${tier} tier: exact prices, mint identities, global metrics and optional endpoints`, async () => {
  const r = rig(tier);
  const prices = await r.provider.prices(["SOL", SOL, USDC, TAIL, USDC]);
  assert.equal(prices.SOL?.value, "145.1234567890123456789");
  assert.equal(prices[SOL]?.value, prices.SOL?.value);
  assert.equal(prices[TAIL]?.value, "0.000000234567890123456789");
  assert.equal(prices[TAIL]?.source, "cmc");
  assert.equal(prices[TAIL]?.observedAt, AT);
  assert.equal(prices[TAIL]?.sourceAt, AT - 1000);
  assert.equal(prices[TAIL]?.stale, false);
  if (tier === "event") {
    assert.equal(prices[USDC]?.value, "1.000000000000000001");
    assert.equal(prices[USDC]?.source, "cmc");
  } else {
    // Reduced tier has only /v1/cryptocurrency/map; USDC's primary platform is Ethereum, so it is absent on Solana.
    assert.equal(prices[USDC], undefined);
  }
  const infoTarget = tier === "event" ? USDC : TAIL;
  const info = await r.provider.tokenInfo(infoTarget);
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

// ---- Change request regressions (G-M1 CR-1 to CR-5) ----

test("CR-1: /v2/cryptocurrency/info resolves alternate-chain Solana contract via contract_address[].platform.coin.id", async () => {
  const r = rig("event");
  const prices = await r.provider.prices([USDC]);
  assert.equal(prices[USDC]?.value, "1.000000000000000001");
  assert.equal(prices[USDC]?.stale, false);
  assert.ok(r.calls.some((url) => url.pathname === INFO && url.searchParams.get("address") === USDC));
  assert.ok(r.calls.every((url) => url.pathname !== MAP));

  // A contract_address entry on Ethereum (coin id 1027) must never resolve as Solana even with the same address string.
  const ethOnly = rig("event", { gate: { gate: "G-M1", endpoints: [{ path: INFO, status: 200 }, { path: QUOTES_V3, status: 200 }] } });
  ethOnly.bodies.set(INFO, JSON.stringify({
    status: { error_code: 0, timestamp: "2026-12-04T12:00:00.000Z" },
    data: {
      "3408": {
        id: 3408,
        platform: { id: "1027", name: "Ethereum", token_address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
        contract_address: [{ contract_address: USDC, platform: { name: "Ethereum", coin: { id: "1027", name: "Ethereum", symbol: "ETH", slug: "ethereum" } } }],
      },
    },
  }));
  assert.deepEqual(await ethOnly.provider.prices([USDC]), {});
});

test("CR-2: /v1/cryptocurrency/map matches Solana by numeric network id 16 and ignores coin id 5426", async () => {
  const r = rig("reduced");
  const prices = await r.provider.prices([TAIL, USDC]);
  // BONK has primary platform id 16 (Solana) in map.json -> resolves.
  assert.equal(prices[TAIL]?.value, "0.000000234567890123456789");
  // USDC has primary platform id 1 (Ethereum) in map.json -> absent on map-only lookup.
  assert.equal(prices[USDC], undefined);

  // A map row carrying coin id 5426 as platform.id must NOT match as Solana network id 16.
  const wrongId = rig("reduced");
  wrongId.bodies.set(MAP, JSON.stringify({
    status: { error_code: 0, timestamp: "2026-12-04T12:00:00.000Z" },
    data: [{ id: 23095, name: "Bonk", symbol: "BONK", slug: "bonk1", rank: 95, platform: { id: 5426, name: "Solana", token_address: TAIL } }],
  }));
  assert.deepEqual(await wrongId.provider.prices([TAIL]), {});
});

test("CR-3: /v4/dex/spot-pairs/latest always includes dex_slug", async () => {
  const r = rig("event");
  const pools = await r.provider.pools(USDC);
  assert.equal(pools.length, 1);
  const spotCalls = r.calls.filter((url) => url.pathname === SPOTS);
  assert.equal(spotCalls.length, 2);
  for (const url of spotCalls) {
    assert.equal(url.searchParams.get("network_slug"), "solana");
    assert.equal(url.searchParams.get("dex_slug"), CMC_DEFAULT_DEX_SLUGS.join(","));
  }

  const custom = rig("event", { dexSlugs: ["raydium", "orca"] });
  await custom.provider.pools(USDC);
  for (const url of custom.calls.filter((u) => u.pathname === SPOTS)) {
    assert.equal(url.searchParams.get("dex_slug"), "raydium,orca");
  }
});

test("CR-4: /v4/dex/spot-pairs/latest and /v4/dex/pairs/quotes/latest accept capitalised Solana network_slug", async () => {
  const r = rig("event");
  const spotPools = await r.provider.pools(USDC);
  assert.equal(spotPools.length, 1);
  assert.equal(spotPools[0]!.pool, POOL);

  const pairOnly = rig("event", { pairs: [POOL], gate: { gate: "G-M1", endpoints: [{ path: PAIRS, status: 200 }] } });
  const pairPools = await pairOnly.provider.pools(USDC);
  assert.equal(pairPools.length, 1);
  assert.equal(pairPools[0]!.pool, POOL);

  // Non-Solana network_slug still fails closed.
  const wrongNet = rig("event", { gate: { gate: "G-M1", endpoints: [{ path: SPOTS, status: 200 }] } });
  wrongNet.bodies.set(SPOTS, fixture("pairs").replace('"network_slug": "Solana"', '"network_slug": "Ethereum"'));
  await assert.rejects(wrongNet.provider.pools(USDC), /CMC endpoint unavailable/);
});

test("CR-5: excluded G-M1 failing endpoints record reasons and are never enabled even if listed 200", async () => {
  assert.ok(CMC_EXCLUDED_ENDPOINTS["/v4/dex/pairs/ohlcv/latest"]?.includes("500"));
  assert.ok(CMC_EXCLUDED_ENDPOINTS["/v1/dex/token-liquidity/query"]?.includes("400"));
  const r = rig("event", {
    gate: {
      gate: "G-M1",
      endpoints: [
        { path: "/v4/dex/pairs/ohlcv/latest", status: 200 },
        { path: "/v1/dex/token-liquidity/query", status: 200 },
      ],
    },
  });
  assert.deepEqual(await r.provider.prices(["SOL"]), {});
  assert.deepEqual(await r.provider.pools(USDC), []);
  await assert.rejects(r.provider.history("SOL", "1D"), /not enabled/);
  assert.equal(r.calls.length, 0);
});

// ---- Cache and rate limiter tests ----

test("cache: two identical calls inside the cache window make one outbound request", async () => {
  const r = rig("event");
  const first = await r.provider.prices(["SOL"]);
  r.setTime(AT + 5_000);
  const second = await r.provider.prices(["SOL"]);
  assert.equal(r.calls.length, 1);
  assert.equal(r.logs.length, 1);
  assert.equal(second.SOL?.value, first.SOL?.value);
  assert.equal(second.SOL?.observedAt, AT);
  assert.equal(second.SOL?.stale, false);

  // After the 15s cache window expires, a second outbound request is made.
  r.setTime(AT + 15_000);
  await r.provider.prices(["SOL"]);
  assert.equal(r.calls.length, 2);
  assert.equal(r.logs.length, 2);
});

test("rate limiter: outbound requests respect rateLimitPerMinute and minIntervalMs", async () => {
  const r = rig("event", { cacheTtlMs: 0, rateLimitPerMinute: 2, minIntervalMs: 1_500 });
  await r.provider.prices(["SOL"]);
  await r.provider.prices(["SOL"]);
  // Second call waited minIntervalMs (1500 ms).
  assert.deepEqual(r.sleeps, [1_500]);
  await r.provider.prices(["SOL"]);
  // Third call hit the 2/minute window (60_000 - 1_500 = 58_500 ms).
  assert.deepEqual(r.sleeps, [1_500, 58_500]);
  assert.equal(r.calls.length, 3);
});

// ---- Resilience, staleness and wire behavior ----

test("403 retains last successful quote with original observation and stale mark, then recovers", async () => {
  const r = rig("event", { cacheTtlMs: 0 });
  const first = (await r.provider.prices(["SOL"])).SOL!;
  r.failures.set(QUOTES_V3, 403);
  r.setTime(AT + 1000);
  assert.deepEqual((await r.provider.prices(["SOL"])).SOL, { ...first, stale: true });
  assert.equal(r.logs.at(-1)?.status, 403);
  assert.equal(r.logs.at(-1)?.lastLiveAt, AT);
  r.failures.delete(QUOTES_V3);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, false);
  assert.equal(r.logs.at(-1)?.lastLiveAt, AT + 1000);
});

test("each endpoint retains its own good response on 403, exposing stale through Reading", async () => {
  const r = rig("event", { cacheTtlMs: 0, pairs: [EXTRA_POOL] });
  await r.provider.prices([USDC]);
  await r.provider.global!();
  await r.provider.pools(USDC);
  for (const path of [INFO, QUOTES_V3, GLOBAL, FEAR, SPOTS, PAIRS]) r.failures.set(path, 403);
  r.readings.length = 0;
  assert.equal((await r.provider.prices([USDC]))[USDC]?.stale, true);
  assert.equal((await r.provider.global!()).fearGreed, 40);
  assert.equal((await r.provider.pools(USDC)).length, 1);
  assert.equal(r.readings.length, 7);
  assert.ok(r.readings.every((reading) => reading.stale && reading.observedAt === AT));
});

test("stale mapping propagates even when quote refresh succeeds", async () => {
  const r = rig("reduced", { cacheTtlMs: 0 });
  await r.provider.prices([TAIL]);
  r.failures.set(MAP, 403);
  assert.equal((await r.provider.prices([TAIL]))[TAIL]?.stale, true);
});

test("cold permission failure is explicit and errors never echo credentials or bodies", async () => {
  const r = rig();
  r.failures.set(QUOTES_V3, 403);
  await assert.rejects(r.provider.prices(["SOL"]), { message: `CMC endpoint unavailable: ${QUOTES_V3}` });
  assert.equal(r.logs.at(-1)?.lastLiveAt, undefined);
  r.failures.set(QUOTES_V3, "test-key in transport error");
  await assert.rejects(r.provider.prices(["SOL"]), { message: `CMC endpoint unavailable: ${QUOTES_V3}` });
  assert.equal(r.logs.at(-1)?.status, 0);
});

test("cache is isolated by query; failure for another mint never reuses a SOL response", async () => {
  const r = rig("event", { cacheTtlMs: 0 });
  await r.provider.prices(["SOL"]);
  r.failures.set(QUOTES_V3, 403);
  await assert.rejects(r.provider.prices([USDC]));
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

for (const failure of [429, 500, "timeout"]) test(`last good response survives ${failure}`, async () => {
  const r = rig("event", { cacheTtlMs: 0 });
  await r.provider.prices(["SOL"]);
  r.failures.set(QUOTES_V3, failure);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

test("invalid JSON, malformed money, API-level errors and missing data cannot overwrite cache", async () => {
  const r = rig("event", { cacheTtlMs: 0 });
  const first = (await r.provider.prices(["SOL"])).SOL!;
  for (const raw of ["{", fixture("quotes-v3").replace("145.1234567890123456789", '"NaN"'), fixture("quotes-v3").replace('"error_code": 0', '"error_code": 1006'), '{"status":{"error_code":0,"timestamp":"2026-12-04T12:00:00Z"}}']) {
    r.bodies.set(QUOTES_V3, raw);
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
  for (const value of [null, { gate: "G-M1", endpoints: [] }, { gate: "G-M1", expiresAt: "2026-12-03T00:00:00Z", endpoints: [{ path: QUOTES_V2, status: 200 }] }]) {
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
  const p = createCoinMarketCap({ ...r.options, gate: { gate: "G-M1", endpoints: [{ path: QUOTES_V2, status: 200 }], expiresAt: "2026-12-04T12:01:00Z" } });
  await p.prices(["SOL"]);
  r.setTime(AT + 120_000);
  assert.equal((await p.prices(["SOL"])).SOL?.stale, true);
  assert.equal(r.calls.length, 1);
});

test("aged, missing and future source quote times are stale", async () => {
  const r = rig("event", { cacheTtlMs: 0 });
  r.setTime(AT + 120_000);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
  r.setTime(AT - 2000);
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
  r.setTime(AT);
  r.bodies.set(QUOTES_V3, fixture("quotes-v3").replaceAll('"last_updated": "2026-12-04T12:00:00.000Z"', '"other_time": null'));
  assert.equal((await r.provider.prices(["SOL"])).SOL?.stale, true);
});

test("unknown and ambiguous mints never resolve by symbol", async () => {
  const r = rig("reduced", { cacheTtlMs: 0 });
  assert.deepEqual(await r.provider.prices(["11111111111111111111111111111111"]), {});
  const body = JSON.parse(fixture("map"));
  body.data.push({ ...body.data[2], id: 99999 });
  r.bodies.set(MAP, JSON.stringify(body));
  assert.equal((await r.provider.prices([TAIL]))[TAIL]?.stale, true);
  const cold = rig("reduced");
  cold.bodies.set(MAP, JSON.stringify(body));
  await assert.rejects(cold.provider.prices([TAIL]), /CMC endpoint unavailable/);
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
  const r = rig("event", { cacheTtlMs: 0 });
  const p = createCoinMarketCap({ ...r.options, cacheTtlMs: 0, onReading: (reading) => { reading.value = {}; } });
  const first = await p.prices(["SOL"]);
  first.SOL!.value = "0";
  r.failures.set(QUOTES_V3, 403);
  assert.equal((await p.prices(["SOL"])).SOL?.value, "145.1234567890123456789");
});

test("wire parsing preserves digits, expands notation, and rejects malformed numeric input", () => {
  assert.equal(decimal("2.34567890123456789e-7"), "0.000000234567890123456789");
  assert.equal(decimal("1.25e3"), "1250");
  assert.deepEqual(parseWire('{"value":999999999999999999.1234,"text":"123\\"4"}'), { value: "999999999999999999.1234", text: '123"4' });
  for (const value of ["1e1001", "-1", "Infinity", "01", 1]) assert.throws(() => decimal(value));
  for (const raw of ['{1:2}', '{"x":01}', '{"x":NaN}']) assert.throws(() => parseWire(raw));
});

test("keyed check driver replays all enabled methods offline", async () => {
  const r = rig("event", { pairs: [EXTRA_POOL] });
  const summary = await checkCoinMarketCap(r.provider, TAIL);
  assert.equal(summary.prices[USDC]?.value, "1.000000000000000001");
  assert.ok([INFO, QUOTES_V3, GLOBAL, FEAR, SPOTS, PAIRS].every((path) => r.calls.some((call) => call.pathname === path)));
  // With cache active, a second call reuses cached fresh readings; expire cache then inject 403 to verify stale rejection.
  r.setTime(AT + 20_000);
  r.failures.set(QUOTES_V3, 403);
  await assert.rejects(checkCoinMarketCap(r.provider, TAIL), /incomplete or stale/);
});

test("V1, V2 and V3 ID quote wire forms remain gated independently", async () => {
  for (const [version, file] of [["v1", "quotes"], ["v2", "quotes"], ["v3", "quotes-v3"]] as const) {
    const r = rig("reduced");
    const path = `/${version}/cryptocurrency/quotes/latest`;
    const provider = createCoinMarketCap({
      ...r.options,
      gate: { gate: "G-M1", endpoints: [{ path, status: 200 }] },
      fetch: async (input) => {
        assert.equal(new URL(String(input)).pathname, path);
        return new Response(fixture(file));
      },
    });
    assert.equal((await provider.prices(["SOL"])).SOL?.value, "145.1234567890123456789");
  }
});

test("mint map traverses pages before declaring an address absent", async () => {
  const r = rig("reduced");
  const starts: string[] = [];
  const provider = createCoinMarketCap({
    ...r.options,
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === MAP) {
        starts.push(url.searchParams.get("start")!);
        if (url.searchParams.get("start") === "1") return new Response(JSON.stringify({ status: { error_code: 0, timestamp: "2026-12-04T12:00:00Z" }, data: Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, platform: null })) }));
        return new Response(fixture("map"));
      }
      return new Response(fixture("quotes"));
    },
  });
  assert.equal((await provider.prices([TAIL]))[TAIL]?.value, "0.000000234567890123456789");
  assert.deepEqual(starts, ["1", "5001"]);
});

test("global, sentiment and pool metadata use provider observation age", async () => {
  const r = rig("event", { pairs: [EXTRA_POOL] });
  for (const name of ["global", "fear", "pairs"]) {
    const raw = fixture(name).replaceAll("2026-12-04T12:00:00.000Z", "2026-12-03T12:00:00.000Z");
    for (const [path, file] of Object.entries(files)) if (file === name) r.bodies.set(path, raw.replace('"timestamp": "2026-12-03T12:00:00.000Z"', '"timestamp": "2026-12-04T12:00:00.000Z"'));
  }
  await r.provider.global!();
  await r.provider.pools(USDC);
  assert.equal(r.readings.length, 5);
  assert.ok(r.readings.every((reading) => reading.stale));
});

test("invalid gate duplication, status, timing, rate limits, dexSlugs and key fail before any calls", () => {
  const r = rig();
  for (const endpoints of [[{ path: QUOTES_V2, status: 200 }, { path: QUOTES_V2, status: 403 }], [{ path: QUOTES_V2, status: "200" }]]) {
    assert.throws(() => createCoinMarketCap({ ...r.options, gate: { gate: "G-M1", endpoints } }));
  }
  assert.throws(() => createCoinMarketCap({ ...r.options, maxAgeMs: -1 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, cacheTtlMs: -1 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, rateLimitPerMinute: 0 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, minIntervalMs: -1 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, timeoutMs: 0 }));
  assert.throws(() => createCoinMarketCap({ ...r.options, dexSlugs: [] }));
  assert.throws(() => createCoinMarketCap({ ...r.options, apiKey: "bad\nkey" }));
  assert.equal(r.calls.length, 0);
});
