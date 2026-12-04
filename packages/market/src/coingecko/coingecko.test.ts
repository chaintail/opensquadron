import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HistoryRangeSchema, PoolLiquiditySchema, PricePointSchema, ReadingExactSchema, TokenInfoSchema } from "@opensquadron/contracts";
import { createCoinGecko, detectCoinGeckoPlan, parseCoinGeckoPlan } from "@opensquadron/market";
import type { CoinGeckoOptions } from "./index.ts";
import { decimal, parseWireJson, signedDecimal } from "./wire.ts";
import { runSmoke } from "./smoke.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCaQWJFiH6GUVQw4kFo";
const BONK_MAINNET = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
const at = 1796385600000;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");

function rig(plan: "demo" | "pro", overrides: Partial<CoinGeckoOptions> = {}) {
  let clock = at;
  const calls: URL[] = [];
  const sleeps: number[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal(url.origin, plan === "demo" ? "https://api.coingecko.com" : "https://pro-api.coingecko.com");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get(`x-cg-${plan}-api-key`), "test-credential");
    assert.equal(headers.get(`x-cg-${plan === "pro" ? "demo" : "pro"}-api-key`), null);
    assert.equal(url.search.includes("test-credential"), false);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    let body: string;
    if (url.pathname.endsWith("/simple/price")) body = fixture("prices-native");
    else if (url.pathname.endsWith("/simple/token_price/solana")) body = fixture("prices-token");
    else if (url.pathname.endsWith("/market_chart")) body = fixture("history");
    else if (url.pathname.endsWith("/pools")) body = fixture("pools");
    else if (url.pathname.includes("/pools/") && url.pathname.endsWith("/trades")) body = fixture("pool-trades");
    else if (url.pathname.includes("/pools/") && url.pathname.includes("/ohlcv/")) body = fixture("pool-ohlcv");
    else if (url.pathname.includes("/onchain/networks/solana/pools/")) body = fixture("pool-detail");
    else if (url.pathname.includes("/onchain/networks/solana/tokens/") && url.pathname.endsWith("/info")) body = fixture("onchain-token-info");
    else if (url.pathname.includes("/onchain/simple/networks/solana/token_price/")) body = fixture("onchain-token-price");
    else if (url.pathname.includes("/contract/")) body = fixture("token-info");
    else throw new Error(`Unexpected test endpoint ${url.pathname}`);
    return new Response(body);
  };
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  const adapter = createCoinGecko({
    plan,
    apiKey: "test-credential",
    fetch: fetcher,
    now: () => clock,
    sleep,
    ...overrides,
  });
  return { calls, sleeps, adapter, setTime: (value: number) => { clock = value; }, advance: (ms: number) => { clock += ms; } };
}

for (const plan of ["demo", "pro"] as const) {
  test(`${plan}: exact mint prices, native SOL alias, metadata, deduplication and batching`, async () => {
    const { adapter, calls } = rig(plan);
    const quotes = await adapter.prices(["SOL", SOL, USDC, BONK, USDC]);
    assert.deepEqual(Object.keys(quotes).sort(), ["SOL", SOL, USDC, BONK].sort());
    assert.equal(quotes.SOL?.value, "130.123456789012345678901234");
    assert.deepEqual(quotes.SOL, quotes[SOL]);
    assert.equal(quotes[USDC]?.value, "0.999999999999999999");
    assert.equal(quotes[BONK]?.value, "0.0000001234567890123456789");
    for (const quote of Object.values(quotes)) {
      ReadingExactSchema.parse(quote);
      assert.equal(quote.source, "coingecko");
      assert.equal(quote.observedAt, at);
      assert.equal(quote.sourceAt, at);
      assert.equal(quote.stale, false);
      assert.match(quote.endpoint!, /include_last_updated_at=true/);
    }
    assert.equal(calls.length, 2);
    for (const url of calls) assert.equal(url.searchParams.get("precision"), "full");
    assert.equal(calls[1]?.searchParams.get("contract_addresses"), `${USDC},${BONK}`);
    assert.deepEqual(await adapter.prices([]), {});
    assert.equal(calls.length, 2);
  });

  test(`${plan}: every history range uses the right path, days and exact values`, async () => {
    const { adapter, calls } = rig(plan);
    for (const [range, days] of [["1D", "1"], ["30D", "30"], ["1Y", "365"]] as const) {
      HistoryRangeSchema.parse(range);
      for (const address of ["SOL", SOL, USDC]) {
        const points = await adapter.history(address, range);
        points.forEach((point) => PricePointSchema.parse(point));
        assert.deepEqual(points, [{ t: 1796299200000, price: "0.0000001234567890123456789" }, { t: at, price: "130" }]);
        const url = calls.at(-1)!;
        assert.equal(url.searchParams.get("days"), days);
        assert.equal(url.searchParams.get("vs_currency"), "usd");
        assert.equal(url.pathname, `/api/v3/coins/solana${address === USDC ? `/contract/${USDC}` : ""}/market_chart`);
      }
    }
  });

  test(`${plan}: onchain pools keep relationship mints, DEX and exact liquidity`, async () => {
    const { adapter, calls } = rig(plan);
    for (const address of [SOL, USDC]) {
      const pools = await adapter.pools(address);
      assert.equal(pools.length, 1);
      pools.forEach((pool) => PoolLiquiditySchema.parse(pool));
      assert.deepEqual(pools[0], {
        pool: POOL, dex: "raydium", baseMint: SOL, quoteMint: USDC,
        reserveUsd: "12345678901234567890.123456789", volume24hUsd: "98765.432100", source: "coingecko", observedAt: at,
      });
      assert.equal(calls.at(-1)?.pathname, `/api/v3/onchain/networks/solana/tokens/${address}/pools`);
      assert.equal(calls.at(-1)?.searchParams.get("page"), "1");
    }
  });

  test(`${plan}: token info preserves large numbers and reports no invented safety data`, async () => {
    const { adapter, calls } = rig(plan);
    const info = await adapter.tokenInfo(USDC);
    TokenInfoSchema.parse(info);
    assert.deepEqual(info, { marketCapUsd: "9007199254740993.123456789", volume24hUsd: "123456789.000000001", flags: [] });
    assert.equal(calls[0]?.pathname, `/api/v3/coins/solana/contract/${USDC}`);
  });

  test(`${plan}: smoke driver exercises SOL, USDC, one pool, history and token info offline`, async () => {
    const { adapter, calls } = rig(plan);
    const result = await runSmoke(adapter);
    assert.ok(result.prices.SOL);
    assert.ok(result.prices[USDC]);
    assert.equal(result.pool.baseMint, SOL);
    assert.equal(calls.length, 5);
  });

  test(`${plan}: price batches split at the documented contract limit`, async () => {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const mints = Array.from({ length: 516 }, (_, i) => "1".repeat(30) + alphabet[Math.floor(i / 58)]! + alphabet[i % 58]!);
    const batches: string[][] = [];
    const { adapter } = rig(plan, { fetch: async (input) => {
      batches.push(new URL(String(input)).searchParams.get("contract_addresses")!.split(","));
      return new Response("{}");
    } });
    await adapter.prices(mints);
    assert.deepEqual(batches.map((batch) => batch.length), [515, 1]);
    assert.deepEqual(batches.flat(), mints);
  });

  for (const status of [401, 403, 404, 429, 500]) {
    test(`${plan}: HTTP ${status} is explicit, has no credentials and is not retried`, async () => {
      let calls = 0;
      const { adapter } = rig(plan, { fetch: async () => { calls++; return new Response("test-credential", { status }); } });
      await assert.rejects(adapter.prices([USDC]), { message: `CoinGecko HTTP ${status}` });
      assert.equal(calls, 1);
    });
  }
}

// ---- Plan parsing and /key auto-detection ----

test("parseCoinGeckoPlan accepts demo, pro, or empty; rejects unknown values", () => {
  assert.equal(parseCoinGeckoPlan(undefined), undefined);
  assert.equal(parseCoinGeckoPlan("  "), undefined);
  assert.equal(parseCoinGeckoPlan("demo"), "demo");
  assert.equal(parseCoinGeckoPlan(" pro "), "pro");
  assert.throws(() => parseCoinGeckoPlan("free"), /Invalid CoinGecko plan/);
});

test("detectCoinGeckoPlan probes /key on the paid host once: 200 -> pro, 400/401/403 -> demo", async () => {
  const proCalls: URL[] = [];
  const detectedPro = await detectCoinGeckoPlan({
    apiKey: "test-pro-key",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      proCalls.push(url);
      assert.equal(url.href, "https://pro-api.coingecko.com/api/v3/key");
      assert.equal(new Headers(init?.headers).get("x-cg-pro-api-key"), "test-pro-key");
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({ plan: "Other", rate_limit_request_per_minute: 500, monthly_call_credit: 500000 }));
    },
  });
  assert.equal(detectedPro, "pro");
  assert.equal(proCalls.length, 1);

  for (const status of [400, 401, 403]) {
    let calls = 0;
    const detectedDemo = await detectCoinGeckoPlan({
      apiKey: "test-demo-key",
      fetch: async () => {
        calls++;
        return new Response(JSON.stringify({ status: { error_code: 10011, error_message: "Use demo host" } }), { status });
      },
    });
    assert.equal(detectedDemo, "demo");
    assert.equal(calls, 1);
  }

  // Transient server or transport failures never silently downgrade to demo and never echo credentials.
  await assert.rejects(
    detectCoinGeckoPlan({ apiKey: "secret-key", fetch: async () => new Response("secret-key", { status: 500 }) }),
    { message: "CoinGecko HTTP 500" },
  );
  await assert.rejects(
    detectCoinGeckoPlan({ apiKey: "secret-key", fetch: async () => { throw new Error("secret-key"); } }),
    { message: "CoinGecko plan detection failed" },
  );
});

// ---- Paid-tier onchain endpoints ----

test("pro: poolDetail returns exact decimals, relationships, windows and Reading metadata", async () => {
  const { adapter, calls } = rig("pro");
  const reading = await adapter.poolDetail(POOL);
  assert.equal(reading.source, "coingecko");
  assert.equal(reading.observedAt, at);
  assert.equal(reading.stale, false);
  assert.equal(reading.endpoint, `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${POOL}`);
  PoolLiquiditySchema.parse(reading.value);
  assert.equal(reading.value.pool, POOL);
  assert.equal(reading.value.dex, "raydium");
  assert.equal(reading.value.name, "SOL / USDC");
  assert.equal(reading.value.baseMint, SOL);
  assert.equal(reading.value.quoteMint, USDC);
  assert.equal(reading.value.reserveUsd, "12345678901234567890.123456789");
  assert.equal(reading.value.volume24hUsd, "98765.432100");
  assert.equal(reading.value.basePriceUsd, "130.123456789012345678901234");
  assert.equal(reading.value.quotePriceUsd, "0.999999999999999999");
  assert.equal(reading.value.feePct, "0.25");
  assert.equal(reading.value.lockedLiquidityPct, "12.5");
  assert.equal(reading.value.fdvUsd, "75000000000.123456789");
  assert.equal(reading.value.marketCapUsd, undefined);
  assert.equal(reading.value.createdAt, Date.parse("2026-12-03T14:30:19Z"));
  assert.equal(reading.value.priceChangePct?.h24, "-12.382");
  assert.equal(reading.value.transactions?.h24?.uniqueTraders, 10);
  assert.equal(calls.length, 1);
});

test("pro: poolTrades parses exact trade amounts, prices, trader and timestamps", async () => {
  const { adapter, calls } = rig("pro");
  const reading = await adapter.poolTrades(POOL);
  assert.equal(reading.source, "coingecko");
  assert.equal(reading.observedAt, at);
  assert.equal(reading.stale, false);
  assert.equal(reading.endpoint, `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${POOL}/trades`);
  assert.equal(reading.value.length, 1);
  assert.deepEqual(reading.value[0], {
    id: "solana_477509306_5yf2yEjZVxjFyNWqm7gjomaSGXGFtjAwuoKK3F2uHTfCg7FhYNRnrLYeGCLddCiyunC5VwNrhCiaW6Ym6wqCaF21_5",
    blockNumber: 477509306,
    blockTimestamp: Date.parse("2026-12-04T11:59:50Z"),
    txHash: "5yf2yEjZVxjFyNWqm7gjomaSGXGFtjAwuoKK3F2uHTfCg7FhYNRnrLYeGCLddCiyunC5VwNrhCiaW6Ym6wqCaF21",
    trader: "Jn9fkJcmAja8Sas3osYYTSR7ciwxDQYytJ3MYoYsRwx",
    kind: "sell",
    fromToken: SOL,
    toToken: USDC,
    fromAmount: "1.250000000000000001",
    toAmount: "162.654321",
    priceFromUsd: "130.1234567890123456789",
    priceToUsd: "1.000000000000000001",
    volumeUsd: "162.6543210987654321",
    anomalous: false,
  });
  assert.equal(calls.length, 1);
});

test("pro: poolOhlcv parses exact candles, timestamps in ms, timeframe and query options", async () => {
  const { adapter, calls } = rig("pro");
  const reading = await adapter.poolOhlcv(POOL, "day", { limit: 7, aggregate: 1 });
  assert.equal(reading.source, "coingecko");
  assert.equal(reading.observedAt, at);
  assert.equal(reading.stale, false);
  assert.equal(calls[0]?.pathname, `/api/v3/onchain/networks/solana/pools/${POOL}/ohlcv/day`);
  assert.equal(calls[0]?.searchParams.get("limit"), "7");
  assert.equal(calls[0]?.searchParams.get("aggregate"), "1");
  assert.deepEqual(reading.value, [
    {
      t: 1796342400000,
      open: "129.500000000000000001",
      high: "132.75",
      low: "128.125",
      close: "130.1234567890123456789",
      volume: "3154551.9480824233",
    },
    {
      t: 1796256000000,
      open: "125.0",
      high: "131.0",
      low: "124.5",
      close: "129.5",
      volume: "2500000",
    },
  ]);
});

test("pro: onchainTokenInfo parses holders distribution, mint authority and freeze authority", async () => {
  const { adapter, calls } = rig("pro");
  const reading = await adapter.onchainTokenInfo(BONK_MAINNET);
  assert.equal(reading.source, "coingecko");
  assert.equal(reading.observedAt, at);
  assert.equal(reading.stale, false);
  assert.equal(reading.endpoint, `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/${BONK_MAINNET}/info`);
  assert.deepEqual(reading.value, {
    address: BONK_MAINNET,
    name: "Bonk",
    symbol: "Bonk",
    decimals: 5,
    coingeckoCoinId: "bonk",
    holders: {
      count: 1015162,
      top10Pct: "40.7234",
      rank11To20Pct: "9.7992",
      rank21To40Pct: "11.391",
      restPct: "38.0864",
      lastUpdated: Date.parse("2026-12-04T11:58:00Z"),
    },
    mintAuthority: "no",
    freezeAuthority: "yes",
    isHoneypot: "no",
    gtScore: "57.03318181818182",
    gtVerified: true,
    developerAddress: "ERo5RiMfU5GcuWwmikUr6ZpcCGy79nmMrpmTak6DmDQG",
    developerHoldingPct: "0.125",
  });
  assert.equal(calls.length, 1);
});

test("pro: onchainTokenPrices parses exact decimal prices, omits unlisted mints and batches at 100", async () => {
  const { adapter, calls } = rig("pro");
  const prices = await adapter.onchainTokenPrices([USDC, BONK_MAINNET, BONK, USDC]);
  assert.deepEqual(Object.keys(prices).sort(), [BONK_MAINNET, USDC].sort());
  ReadingExactSchema.parse(prices[USDC]);
  ReadingExactSchema.parse(prices[BONK_MAINNET]);
  assert.equal(prices[USDC]?.value, "1.0025746939060802191358892510471938738807284");
  assert.equal(prices[BONK_MAINNET]?.value, "0.00000192914272649075516165867186057324023929297189");
  assert.equal(prices[BONK], undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(await adapter.onchainTokenPrices([]), {});
  assert.equal(calls.length, 1);

  // Batching at 100 mints per request.
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const many = Array.from({ length: 101 }, (_, i) => "1".repeat(30) + alphabet[Math.floor(i / 58)]! + alphabet[i % 58]!);
  const batches: number[] = [];
  const batchRig = rig("pro", {
    fetch: async (input) => {
      const seg = new URL(String(input)).pathname.split("/").at(-1)!;
      batches.push(seg.split(",").length);
      return new Response('{"data":{"attributes":{"token_prices":{}}}}');
    },
  });
  await batchRig.adapter.onchainTokenPrices(many);
  assert.deepEqual(batches, [100, 1]);
});

test("paid-tier endpoints reject invalid inputs before issuing any request", async () => {
  const { adapter, calls } = rig("pro");
  await assert.rejects(adapter.poolDetail("bad"), /Invalid Solana mint/);
  await assert.rejects(adapter.poolTrades("bad"), /Invalid Solana mint/);
  await assert.rejects(adapter.poolOhlcv("bad", "day"), /Invalid Solana mint/);
  await assert.rejects(adapter.poolOhlcv(POOL, "week" as "day"), /timeframe/);
  await assert.rejects(adapter.poolOhlcv(POOL, "day", { limit: 0 }), /limit/);
  await assert.rejects(adapter.poolOhlcv(POOL, "day", { aggregate: 1001 }), /aggregate/);
  await assert.rejects(adapter.onchainTokenInfo("bad"), /Invalid Solana mint/);
  await assert.rejects(adapter.onchainTokenPrices(["SOL"]), /Invalid Solana mint/);
  assert.equal(calls.length, 0);
});

// ---- Cache and rate limiter ----

test("cache: two identical calls inside the cache window make one outbound request", async () => {
  const { adapter, calls, advance } = rig("pro");
  const first = await adapter.prices([USDC]);
  advance(5_000);
  const second = await adapter.prices([USDC]);
  assert.equal(calls.length, 1);
  assert.equal(second[USDC]?.value, first[USDC]?.value);
  assert.equal(second[USDC]?.observedAt, at);

  // Paid endpoints go through the exact same cache.
  await adapter.poolDetail(POOL);
  await adapter.poolDetail(POOL);
  assert.equal(calls.length, 2);

  await adapter.onchainTokenInfo(BONK_MAINNET);
  await adapter.onchainTokenInfo(BONK_MAINNET);
  assert.equal(calls.length, 3);

  await adapter.onchainTokenPrices([USDC, BONK_MAINNET]);
  await adapter.onchainTokenPrices([USDC, BONK_MAINNET]);
  assert.equal(calls.length, 4);

  // After the 15s cache window expires, a fresh request is issued.
  advance(15_000);
  await adapter.prices([USDC]);
  assert.equal(calls.length, 5);
});

test("cache isolates mutations to returned objects", async () => {
  const { adapter, calls } = rig("pro");
  const first = await adapter.poolDetail(POOL);
  first.value.reserveUsd = "0";
  const second = await adapter.poolDetail(POOL);
  assert.equal(calls.length, 1);
  assert.equal(second.value.reserveUsd, "12345678901234567890.123456789");
});

test("rate limiter: outbound requests respect rateLimitPerMinute and minIntervalMs", async () => {
  const { adapter, calls, sleeps } = rig("pro", { cacheTtlMs: 0, rateLimitPerMinute: 2, minIntervalMs: 1_500 });
  await adapter.prices(["SOL"]);
  await adapter.prices(["SOL"]);
  assert.deepEqual(sleeps, [1_500]);
  await adapter.prices(["SOL"]);
  assert.deepEqual(sleeps, [1_500, 58_500]);
  assert.equal(calls.length, 3);
});

// ---- Existing edge-case tests ----

test("attribution matches the G-CG1 file word for word", () => {
  const gate = readFileSync(new URL("../../../../docs/listings/coingecko-attribution.md", import.meta.url), "utf8");
  const { attribution } = rig("demo").adapter;
  assert.ok(gate.includes(`Line: **${attribution!.text}**`));
  assert.ok(gate.includes(`Link target: ${attribution!.url}`));
});

for (const [label, updated, observed, stale] of [
  ["age boundary", 1796385600, at + 120000, false],
  ["past age limit", 1796385600, at + 120001, true],
  ["unknown timestamp", null, at, true],
  ["future timestamp", 1796385601, at, true],
  ["zero timestamp", 0, at, true],
] as const) {
  test(`staleness: ${label}`, async () => {
    const { adapter } = rig("demo", { now: () => observed, fetch: async () => new Response(JSON.stringify({ [USDC]: { usd: "1", last_updated_at: updated } })) });
    assert.equal((await adapter.prices([USDC]))[USDC]?.stale, stale);
  });
}

test("unlisted and null prices are absent, never zero", async () => {
  const { adapter } = rig("demo", { fetch: async () => new Response(`{"${USDC}":{"usd":null}}`) });
  assert.deepEqual(await adapter.prices([USDC, BONK]), {});
});

test("empty pools/history and unavailable optional token metrics remain empty", async () => {
  const { adapter } = rig("demo", { fetch: async (url) => new Response(String(url).includes("/pools") ? '{"data":[]}' : String(url).includes("market_chart") ? '{"prices":[]}' : '{"market_data":{"market_cap":{"usd":null}}}') });
  assert.deepEqual(await adapter.pools(SOL), []);
  assert.deepEqual(await adapter.history("SOL", "1D"), []);
  assert.deepEqual(await adapter.tokenInfo(USDC), { flags: [] });
});

for (const body of ["not JSON", "{}", "[]", '{"error":"test-credential"}', '{"status":{"error_code":10010}}', `{"${USDC}":{"usd":-1}}`, `{"${USDC}":{"usd":"NaN"}}`]) {
  test(`invalid responses fail: ${body.slice(0, 40)}`, async () => {
    const { adapter } = rig("demo", { fetch: async () => new Response(body) });
    if (body === "{}") assert.deepEqual(await adapter.prices([USDC]), {});
    else await assert.rejects(adapter.prices([USDC]), (error: Error) => !error.message.includes("test-credential"));
  });
}

test("transport failure and timeout do not reveal credentials", async () => {
  for (const error of [new Error("test-credential"), new DOMException("test-credential", "TimeoutError")]) {
    const { adapter } = rig("demo", { fetch: async () => { throw error; } });
    await assert.rejects(adapter.prices([USDC]), { message: "CoinGecko request or response failed" });
  }
});

test("invalid inputs never issue a request", async () => {
  const { adapter, calls } = rig("demo");
  await assert.rejects(adapter.prices(["SOL", "bad/mint"]));
  await assert.rejects(adapter.history("SOL", "bad" as "1D"));
  await assert.rejects(adapter.pools("SOL"));
  await assert.rejects(adapter.tokenInfo("bad"));
  assert.equal(calls.length, 0);
  for (const apiKey of ["", " ", "x\ny"]) assert.throws(() => createCoinGecko({ plan: "demo", apiKey }));
  assert.throws(() => createCoinGecko({ plan: "other" as "demo", apiKey: "x" }));
  assert.throws(() => createCoinGecko({ plan: "pro", apiKey: "x", timeoutMs: 0 }));
  assert.throws(() => createCoinGecko({ plan: "pro", apiKey: "x", cacheTtlMs: -1 }));
  assert.throws(() => createCoinGecko({ plan: "pro", apiKey: "x", rateLimitPerMinute: 0 }));
  assert.throws(() => createCoinGecko({ plan: "pro", apiKey: "x", minIntervalMs: -1 }));
});

test("lossless JSON and exponent conversion preserve numeric lexemes and string escapes", () => {
  assert.deepEqual(parseWireJson('{"n":9007199254740993.01,"text":"123 \\\" 1e2","yes":true,"none":null}'), { n: "9007199254740993.01", text: '123 " 1e2', yes: true, none: null });
  for (const [input, output] of [["1e-18", "0.000000000000000001"], ["0.001e2", "0.1"], ["1.20e+3", "1200"], ["0e2", "0"], ["1.000", "1.000"]]) assert.equal(decimal(input), output);
  for (const [input, output] of [["-12.382", "-12.382"], ["-1.5e-2", "-0.015"], ["-0", "0"], ["5.5", "5.5"]]) assert.equal(signedDecimal(input), output);
  for (const bad of ["-1", "NaN", "Infinity", "01", "1e1001", 1, null]) assert.throws(() => decimal(bad));
  for (const bad of ['{123:"value"}', '{"x":01}', '{"x":NaN}', '{"x":1,}', '{"x":"unterminated}']) assert.throws(() => parseWireJson(bad));
});

test("malformed history, pool identities, paid responses and token metrics fail explicitly", async () => {
  for (const body of ['{}', '{"prices":[[9007199254740993,1]]}', '{"prices":[[1]]}', '{"prices":[[1,null]]}']) {
    const { adapter } = rig("pro", { fetch: async () => new Response(body) });
    await assert.rejects(adapter.history(USDC, "1D"));
  }
  for (const body of [
    fixture("pools").replace("solana_So111", "ethereum_So111"),
    fixture("pools").replace('"reserve_in_usd":"12345678901234567890.123456789"', '"reserve_in_usd":null'),
    fixture("pools").replaceAll(USDC, BONK),
    '{"data":[{}]}',
  ]) {
    const { adapter } = rig("pro", { fetch: async () => new Response(body) });
    await assert.rejects(adapter.pools(USDC));
  }
  const { adapter } = rig("pro", { fetch: async () => new Response('{"market_data":{"market_cap":{"usd":"-1"}}}') });
  await assert.rejects(adapter.tokenInfo(USDC));

  // Paid endpoints reject mismatched addresses, bad candle shapes, invalid trade kinds and invalid authority strings.
  const badPool = rig("pro", { fetch: async () => new Response(fixture("pool-detail").replaceAll(POOL, BONK)) });
  await assert.rejects(badPool.adapter.poolDetail(POOL));
  const badTrade = rig("pro", { fetch: async () => new Response(fixture("pool-trades").replace('"kind": "sell"', '"kind": "swap"')) });
  await assert.rejects(badTrade.adapter.poolTrades(POOL));
  const badOhlcv = rig("pro", { fetch: async () => new Response('{"data":{"attributes":{"ohlcv_list":[[1796342400,1,2]]}}}') });
  await assert.rejects(badOhlcv.adapter.poolOhlcv(POOL, "day"));
  const badToken = rig("pro", { fetch: async () => new Response(fixture("onchain-token-info").replace('"mint_authority": "no"', '"mint_authority": "maybe"')) });
  await assert.rejects(badToken.adapter.onchainTokenInfo(BONK_MAINNET));
});

test("smoke driver rejects missing prices, stale prices and absent pools", async () => {
  for (const adapter of [
    rig("pro", { now: () => at + 120001 }).adapter,
    rig("pro", { fetch: async () => new Response("{}") }).adapter,
    { ...rig("pro").adapter, pools: async () => [] },
  ]) await assert.rejects(runSmoke(adapter));
});

test("smoke CLI skips without explicit live mode or a key, issuing zero calls", () => {
  for (const args of [[], ["--live"]]) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./smoke.ts", import.meta.url)), ...args], { env: {}, encoding: "utf8" });
    assert.equal(child.status, 0);
    assert.match(child.stdout, /^SKIP live-smoke calls=0 /);
    assert.equal(child.stderr, "");
  }
});
