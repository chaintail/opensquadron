import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import express from "express";
import { ApiErrorSchema, PoolLiquiditySchema, PricePointSchema, ReadingExactSchema } from "@opensquadron/contracts";
import type { Exact, MarketData, Reading } from "@opensquadron/contracts";
import { createCoinGecko, createKeylessMarket } from "@opensquadron/market";
import { errorHandler } from "../../core/errors.ts";
import { createRouter } from "./index.ts";
import { createMarketRouter, MAX_PRICE_MINTS } from "./market.ts";
import type { MarketRouterDeps } from "./market.ts";

const instant = Date.parse("2026-12-04T12:00:00.000Z");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";
const SECRET = "CG-test-key-0123456789";

type Fetch = typeof globalThis.fetch;
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Protocol fixtures shaped like the CoinGecko and Jupiter answers. */
function coingeckoFetch(calls: string[], overrides: { sourceAt?: number; fail?: boolean } = {}): Fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (overrides.fail) return json({ error: `bad key ${SECRET}` }, 401);
    if (url.pathname.endsWith("/simple/price")) {
      return json({ solana: { usd: 150.25, last_updated_at: Math.floor((overrides.sourceAt ?? instant - 5_000) / 1000) } });
    }
    if (url.pathname.endsWith("/simple/token_price/solana")) {
      return json({ [USDC]: { usd: 1.0001, last_updated_at: Math.floor((overrides.sourceAt ?? instant - 5_000) / 1000) } });
    }
    if (url.pathname.endsWith("/market_chart")) return json({ prices: [[instant - 86_400_000, 149.5], [instant, 150.25]] });
    if (url.pathname.includes("/pools")) {
      return json({ data: [{ id: "x", type: "pool", attributes: { address: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2", reserve_in_usd: "1234567.89", volume_usd: { h24: "98765.4321" } }, relationships: { base_token: { data: { id: `solana_${WSOL}` } }, quote_token: { data: { id: `solana_${USDC}` } }, dex: { data: { id: "raydium" } } } }] });
    }
    return json({}, 404);
  }) as Fetch;
}

function jupiterFetch(calls: string[], fail = false) {
  return async (url: string) => {
    calls.push(url);
    const body = JSON.stringify({ [WSOL]: { usdPrice: 150.1, blockId: 4242 }, [USDC]: { usdPrice: 0.9999, blockId: 4242 } });
    return { ok: !fail, status: fail ? 503 : 200, text: async () => body };
  };
}

async function start(t: TestContext, deps: MarketRouterDeps) {
  const app = express();
  app.use("/v1", createMarketRouter(deps));
  app.use(errorHandler);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json() as unknown };
  };
}

const keyed = (calls: string[], o: { sourceAt?: number; fail?: boolean; now?: () => number; cacheTtlMs?: number } = {}): MarketData =>
  createCoinGecko({ plan: "demo", apiKey: SECRET, fetch: coingeckoFetch(calls, o), now: o.now ?? (() => instant), ...(o.cacheTtlMs === undefined ? {} : { cacheTtlMs: o.cacheTtlMs }) });
const keyless = (calls: string[], fail = false) =>
  createKeylessMarket({ jupiter: { fetch: jupiterFetch(calls, fail), now: () => instant } });

test("prices?mints=SOL returns a Reading with source, observation time and endpoint", async (t) => {
  const cg: string[] = [];
  const get = await start(t, { coingecko: keyed(cg), keyless: keyless([]), now: () => instant });
  const { status, body } = await get("/v1/market/prices?mints=SOL");
  assert.equal(status, 200);
  const reading = ReadingExactSchema.parse((body as Record<string, unknown>).SOL);
  assert.equal(reading.source, "coingecko");
  assert.equal(reading.value, "150.25");
  assert.equal(reading.observedAt, instant);
  assert.equal(reading.sourceAt, instant - 5_000);
  assert.equal(reading.stale, false);
  assert.match(reading.endpoint ?? "", /^https:\/\/api\.coingecko\.com\/api\/v3\/simple\/price\?/);
  assert.doesNotMatch(reading.endpoint ?? "", /CG-test/);
});

test("without a key, prices come from the keyless readers and carry their endpoint", async (t) => {
  const jup: string[] = [];
  const get = await start(t, { keyless: keyless(jup) });
  const { status, body } = await get(`/v1/market/prices?mints=SOL,${USDC}`);
  assert.equal(status, 200);
  const out = body as Record<string, Reading<Exact>>;
  assert.equal(ReadingExactSchema.parse(out.SOL).source, "jupiter");
  assert.equal(out.SOL?.value, "150.1");
  assert.equal(out[USDC]?.value, "0.9999");
  assert.match(out.SOL?.endpoint ?? "", /^https:\/\/lite-api\.jup\.ag\/price\/v3/);
  assert.equal(jup.length, 1);
});

test("a failed or stale keyed answer falls back to a fresh keyless one", async (t) => {
  const failing = await start(t, { coingecko: keyed([], { fail: true }), keyless: keyless([]) });
  const a = await failing("/v1/market/prices?mints=SOL");
  assert.equal(a.status, 200);
  assert.equal((a.body as Record<string, Reading<Exact>>).SOL?.source, "jupiter");

  const old = await start(t, { coingecko: keyed([], { sourceAt: instant - 600_000 }), keyless: keyless([]) });
  const b = await old("/v1/market/prices?mints=SOL");
  assert.equal((b.body as Record<string, Reading<Exact>>).SOL?.source, "jupiter");

  const onlyStale = await start(t, { coingecko: keyed([], { sourceAt: instant - 600_000 }), keyless: keyless([], true) });
  const c = await onlyStale("/v1/market/prices?mints=SOL");
  assert.equal(c.status, 200);
  assert.equal((c.body as Record<string, Reading<Exact>>).SOL?.stale, true);
});

test("mints no provider prices are left out", async (t) => {
  const get = await start(t, { keyless: keyless([]) });
  const { status, body } = await get("/v1/market/prices?mints=11111111111111111111111111111111");
  assert.equal(status, 200);
  assert.deepEqual(body, {});
});

test("when every provider fails the answer is an ApiError without provider text", async (t) => {
  const get = await start(t, { coingecko: keyed([], { fail: true }), keyless: keyless([], true) });
  const res = await get("/v1/market/prices?mints=SOL");
  assert.equal(res.status, 502);
  const error = ApiErrorSchema.parse(res.body);
  assert.equal(error.error.code, "PROVIDER_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(res.body), /CG-test|jup\.ag|coingecko/i);
});

test("bad price requests are rejected before any provider is called", async (t) => {
  const jup: string[] = [];
  const get = await start(t, { keyless: keyless(jup) });
  const tooMany = Array.from({ length: MAX_PRICE_MINTS + 1 }, (_, i) => `${"1".repeat(32 - String(i).length)}${i}`).join(",");
  for (const query of ["", "?mints=", "?mints=sol", "?mints=SOL,,USDC", "?mints=not-a-mint", "?mints=SOL&mints=SOL", `?mints=${tooMany}`]) {
    const res = await get(`/v1/market/prices${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(ApiErrorSchema.parse(res.body).error.code, "INVALID_REQUEST");
  }
  assert.equal(jup.length, 0);
});

test("pools and history return contract shapes and are reused within the cache window", async (t) => {
  const cg: string[] = [];
  let time = instant;
  const get = await start(t, { coingecko: keyed(cg, { now: () => time }), keyless: keyless([]), now: () => time, cacheTtlMs: 30_000 });
  const pools = await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(pools.status, 200);
  const rows = (pools.body as unknown[]).map((row) => PoolLiquiditySchema.parse(row));
  assert.equal(rows[0]?.dex, "raydium");
  assert.equal(rows[0]?.reserveUsd, "1234567.89");
  await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(cg.filter((p) => p.includes("/pools")).length, 1);
  time += 31_000;
  await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(cg.filter((p) => p.includes("/pools")).length, 2);

  for (const mint of ["SOL", USDC]) {
    const history = await get(`/v1/market/history?mint=${mint}&range=30D`);
    assert.equal(history.status, 200);
    const points = (history.body as unknown[]).map((p) => PricePointSchema.parse(p));
    assert.equal(points.length, 2);
    assert.ok(points[0]!.t < points[1]!.t);
  }
});

test("pools and history reject bad input and say plainly when no key is configured", async (t) => {
  const keyedGet = await start(t, { coingecko: keyed([]), keyless: keyless([]) });
  for (const path of ["/v1/market/pools", "/v1/market/pools?mint=SOL", "/v1/market/history?mint=SOL", "/v1/market/history?mint=SOL&range=7D", `/v1/market/history?mint=x&range=1D`]) {
    assert.equal((await keyedGet(path)).status, 400, path);
  }
  const bare = await start(t, { keyless: keyless([]) });
  for (const path of [`/v1/market/pools?mint=${USDC}`, "/v1/market/history?mint=SOL&range=1D"]) {
    const res = await bare(path);
    assert.equal(res.status, 503);
    assert.equal(ApiErrorSchema.parse(res.body).error.code, "PROVIDER_NOT_CONFIGURED");
  }
  const failing = await start(t, { coingecko: keyed([], { fail: true }), keyless: keyless([]) });
  const res = await failing(`/v1/market/pools?mint=${USDC}`);
  assert.equal(res.status, 502);
  assert.doesNotMatch(JSON.stringify(res.body), /CG-test/);
});

test("two identical price calls inside the CoinGecko cache window make one outbound request", async (t) => {
  const cg: string[] = [];
  let time = instant;
  const get = await start(t, { coingecko: keyed(cg, { now: () => time }), keyless: keyless([]), now: () => time });
  assert.equal((await get("/v1/market/prices?mints=SOL")).status, 200);
  time += 5_000;
  assert.equal((await get("/v1/market/prices?mints=SOL")).status, 200);
  assert.equal(cg.filter((p) => p.endsWith("/simple/price")).length, 1);
  time += 15_000;
  assert.equal((await get("/v1/market/prices?mints=SOL")).status, 200);
  assert.equal(cg.filter((p) => p.endsWith("/simple/price")).length, 2);
});

test("the router factory reads the plan from the environment and fails closed on a bad one", () => {
  const core = { config: { rpcUrl: "https://rpc.invalid", rpcTimeoutMs: 1000 } } as unknown as Parameters<typeof createRouter>[0];
  assert.equal(typeof createRouter(core, {}), "function");
  assert.equal(typeof createRouter(core, { COINGECKO_API_KEY: SECRET, COINGECKO_PLAN: "pro" }), "function");
  assert.equal(typeof createRouter(core, { COINGECKO_API_KEY: SECRET, COINGECKO_PLAN: "demo" }), "function");
  assert.throws(() => createRouter(core, { COINGECKO_API_KEY: SECRET, COINGECKO_PLAN: "free" }), /COINGECKO_PLAN/);
  assert.equal(typeof createRouter(core, { COINGECKO_PLAN: "free" }), "function");
});

test("when COINGECKO_PLAN is unset and a key is present, /key on the paid host detects pro vs demo once per startup", async (t) => {
  const { createRouter: createCmcRouter } = await import("../market-cmc/index.ts");
  const { createRouter: createIntelRouter } = await import("../intel/index.ts");
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  for (const mode of ["pro", "demo"] as const) {
    const core = { config: { rpcUrl: "https://rpc.invalid", rpcTimeoutMs: 1000 } } as unknown as Parameters<typeof createRouter>[0];
    const seen: { origin: string; pathname: string; header: string | null }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (!url.hostname.endsWith("coingecko.com")) return realFetch(input, init);
      const headers = new Headers(init?.headers);
      seen.push({ origin: url.origin, pathname: url.pathname, header: headers.get("x-cg-pro-api-key") ? "pro" : headers.get("x-cg-demo-api-key") ? "demo" : null });
      if (url.pathname === "/api/v3/key") {
        assert.equal(url.origin, "https://pro-api.coingecko.com");
        return mode === "pro"
          ? json({ plan: "Other", rate_limit_request_per_minute: 500 }, 200)
          : json({ status: { error_code: 10011, error_message: "Demo key on pro host" } }, 400);
      }
      if (url.pathname === "/api/v3/simple/price") {
        assert.equal(url.origin, mode === "pro" ? "https://pro-api.coingecko.com" : "https://api.coingecko.com");
        assert.equal(headers.get(`x-cg-${mode}-api-key`), SECRET);
        return json({ solana: { usd: 150.25, last_updated_at: Math.floor(Date.now() / 1000) } }, 200);
      }
      return json({}, 404);
    }) as Fetch;

    const env = { COINGECKO_API_KEY: SECRET };
    const marketRouter = createRouter(core, env);
    // Mounting sibling routers on the same core reuses the single /key detection call.
    createCmcRouter(core, env);
    createIntelRouter(core, env);

    const app = express();
    app.use("/v1", marketRouter);
    app.use(errorHandler);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    const res = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/market/prices?mints=SOL`);
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, Reading<Exact>>;
    assert.equal(body.SOL?.source, "coingecko");
    assert.equal(seen.filter((c) => c.pathname === "/api/v3/key").length, 1);
    assert.equal(seen.filter((c) => c.pathname === "/api/v3/simple/price").length, 1);
    assert.equal(seen.find((c) => c.pathname === "/api/v3/simple/price")?.header, mode);
  }
});

test("core discovers the folder and serves it under /v1 with no core edit", async (t) => {
  const { createApp } = await import("../../core/index.ts");
  const { loadConfig } = await import("../../core/index.ts");
  const runtime = await createApp(loadConfig({ PORT: "38002", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example" }));
  t.after(() => runtime.close());
  assert.ok(runtime.mountedRoutes.includes("market"));
  const server = createServer(runtime.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/market/prices?mints=not-a-mint`);
  assert.equal(res.status, 400);
});
