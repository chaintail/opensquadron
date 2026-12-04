import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HistoryRangeSchema, PoolLiquiditySchema, PricePointSchema, ReadingExactSchema, TokenInfoSchema } from "@opensquadron/contracts";
import { createCoinGecko } from "@opensquadron/market";
import type { CoinGeckoOptions } from "./index.ts";
import { decimal, parseWireJson } from "./wire.ts";
import { runSmoke } from "./smoke.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCaQWJFiH6GUVQw4kFo";
const at = 1796385600000;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");

function rig(plan: "demo" | "pro", overrides: Partial<CoinGeckoOptions> = {}) {
  const calls: URL[] = [];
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
    else if (url.pathname.includes("/contract/")) body = fixture("token-info");
    else throw new Error(`Unexpected test endpoint ${url.pathname}`);
    return new Response(body);
  };
  return { calls, adapter: createCoinGecko({ plan, apiKey: "test-credential", fetch: fetcher, now: () => at, ...overrides }) };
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
        pool: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", dex: "raydium", baseMint: SOL, quoteMint: USDC,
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
});

test("lossless JSON and exponent conversion preserve numeric lexemes and string escapes", () => {
  assert.deepEqual(parseWireJson('{"n":9007199254740993.01,"text":"123 \\\" 1e2","yes":true,"none":null}'), { n: "9007199254740993.01", text: '123 " 1e2', yes: true, none: null });
  for (const [input, output] of [["1e-18", "0.000000000000000001"], ["0.001e2", "0.1"], ["1.20e+3", "1200"], ["0e2", "0"], ["1.000", "1.000"]]) assert.equal(decimal(input), output);
  for (const bad of ["-1", "NaN", "Infinity", "01", "1e1001", 1, null]) assert.throws(() => decimal(bad));
  for (const bad of ['{123:"value"}', '{"x":01}', '{"x":NaN}', '{"x":1,}', '{"x":"unterminated}']) assert.throws(() => parseWireJson(bad));
});

test("malformed history, pool identities and token metrics fail explicitly", async () => {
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
