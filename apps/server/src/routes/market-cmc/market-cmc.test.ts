import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import express from "express";
import { ApiErrorSchema, CallLogEntrySchema, ReadingExactSchema } from "@opensquadron/contracts";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket } from "@opensquadron/market";
import type { CompositeReading } from "@opensquadron/market";
import { errorHandler } from "../../core/errors.ts";
import { createRouter } from "./index.ts";
import { createMarketCmcRouter } from "./router.ts";

const instant = Date.parse("2026-12-04T12:00:00.000Z");
const stamp = "2026-12-04T12:00:00.000Z";
const CMC_SECRET = "cmc-test-key-0123456789";
const CG_SECRET = "CG-test-key-0123456789";
const WSOL = "So11111111111111111111111111111111111111112";

const GATE = { gate: "G-M1", endpoints: [
  { path: "/v2/cryptocurrency/quotes/latest", status: 200 },
  { path: "/v1/global-metrics/quotes/latest", status: 200 },
  { path: "/v3/fear-and-greed/latest", status: 200 },
] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Protocol fixtures shaped like the CoinMarketCap answers. */
function cmcFetch(opts: { price?: string; fail?: boolean; delayMs?: number } = {}, clock?: { t: number }): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(new Headers(init?.headers).get("X-CMC_PRO_API_KEY"), CMC_SECRET);
    if (clock && opts.delayMs) clock.t += opts.delayMs;
    if (opts.fail) return json({ status: { error_code: 1001, error_message: `bad key ${CMC_SECRET}` } }, 401);
    const status = { timestamp: stamp, error_code: 0, credit_count: 1 };
    if (url.pathname === "/v2/cryptocurrency/quotes/latest") {
      return json({ status, data: { "5426": { id: 5426, quote: { USD: { price: Number(opts.price ?? "100.00"), market_cap: 1000000, volume_24h: 5000, last_updated: stamp } } } } });
    }
    if (url.pathname === "/v1/global-metrics/quotes/latest") {
      return json({ status, data: { btc_dominance: 57.5, quote: { USD: { total_market_cap: 3200000000000, last_updated: stamp } } } });
    }
    if (url.pathname === "/v3/fear-and-greed/latest") return json({ status, data: { value: 40, update_time: stamp } });
    return json({}, 404);
  }) as typeof globalThis.fetch;
}

function coingeckoFetch(price: number): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/simple/price")) return json({ solana: { usd: price, last_updated_at: Math.floor(instant / 1000) } });
    return json({}, 404);
  }) as typeof globalThis.fetch;
}

const jupiter = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ [WSOL]: { usdPrice: 100.2, blockId: 1 } }) });

function build(opts: { cmc?: Parameters<typeof cmcFetch>[0]; cg?: number; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: instant };
  const now = () => clock.t;
  const log = createCallLog({ now });
  const providers = [createKeylessMarket({ jupiter: { fetch: jupiter, now } })] as Parameters<typeof createCompositeMarket>[0]["providers"][number][];
  const cmc = createCoinMarketCap({ gate: GATE, apiKey: CMC_SECRET, fetch: cmcFetch(opts.cmc, clock), now, onCall: log.record });
  providers.push(cmc);
  if (opts.cg !== undefined) providers.push(createCoinGecko({ plan: "demo", apiKey: CG_SECRET, fetch: log.fetch("coingecko", coingeckoFetch(opts.cg)), now }));
  const composite = createCompositeMarket({ providers, now, log });
  return { composite, log, globalEnabled: typeof cmc.global === "function", clock };
}

async function start(t: TestContext, router: express.Router) {
  const app = express();
  app.use("/v1", router);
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

test("composite prices carry the reference reading and the provider gap", async (t) => {
  const get = await start(t, createMarketCmcRouter(build({ cg: 102 })));
  const { status, body } = await get("/v1/market/composite?mints=SOL");
  assert.equal(status, 200);
  const sol = (body as Record<string, CompositeReading>).SOL!;
  const reading = ReadingExactSchema.parse({ value: sol.value, source: sol.source, observedAt: sol.observedAt, sourceAt: sol.sourceAt, stale: sol.stale, endpoint: sol.endpoint });
  assert.equal(reading.source, "cmc");
  assert.equal(reading.value, "100");
  assert.match(reading.endpoint ?? "", /^https:\/\/pro-api\.coinmarketcap\.com\/v2\/cryptocurrency\/quotes\/latest\?/);
  assert.equal(sol.disagreement.marked, true);
  assert.equal(sol.disagreement.bps, 200);
  assert.deepEqual(sol.disagreement.compared, ["cmc", "coingecko", "jupiter"]);
  assert.doesNotMatch(JSON.stringify(body), /cmc-test-key|CG-test/);
});

test("global metrics come from CoinMarketCap with sentiment", async (t) => {
  const get = await start(t, createMarketCmcRouter(build()));
  const { status, body } = await get("/v1/market/global");
  assert.equal(status, 200);
  const g = body as Record<string, unknown>;
  assert.equal(g.marketCapUsd, "3200000000000");
  assert.equal(g.btcDominancePct, "57.5");
  assert.equal(g.fearGreed, 40);
  assert.equal(g.observedAt, instant);
});

test("/v1/market/calls lists each CoinMarketCap endpoint with time, status and latency", async (t) => {
  const clock = { t: instant };
  const get = await start(t, createMarketCmcRouter(build({ clock, cmc: { delayMs: 42 }, cg: 100.1 })));
  assert.deepEqual((await get("/v1/market/calls")).body, []);
  await get("/v1/market/composite?mints=SOL");
  await get("/v1/market/global");
  const { status, body } = await get("/v1/market/calls");
  assert.equal(status, 200);
  const calls = (body as unknown[]).map((c) => CallLogEntrySchema.parse(c));
  const cmc = calls.filter((c) => c.provider === "cmc").map((c) => new URL(c.endpoint).pathname).sort();
  assert.deepEqual(cmc, ["/v1/global-metrics/quotes/latest", "/v2/cryptocurrency/quotes/latest", "/v3/fear-and-greed/latest"]);
  for (const call of calls.filter((c) => c.provider === "cmc")) {
    assert.equal(call.status, 200);
    assert.ok(call.at >= instant);
    assert.equal(call.latencyMs, 42);
    assert.equal(call.endpoint, new URL(call.endpoint).origin + new URL(call.endpoint).pathname);
    assert.equal(call.lastLiveAt, call.at + 42);
  }
  assert.ok(calls.some((c) => c.provider === "coingecko" && c.status === 200));
  assert.doesNotMatch(JSON.stringify(body), /cmc-test-key|CG-test/);
});

test("a failed call is listed with its status and the last live time is kept", async (t) => {
  const clock = { t: instant };
  const deps = build({ clock });
  const get = await start(t, createMarketCmcRouter(deps));
  await get("/v1/market/global");
  // A second reader that fails on the same log: a 401 answer from the provider.
  const failing = createCoinMarketCap({ gate: GATE, apiKey: CMC_SECRET, fetch: cmcFetch({ fail: true }), now: () => clock.t + 1_000, onCall: deps.log.record });
  await failing.global?.().catch(() => undefined);
  const calls = ((await get("/v1/market/calls")).body as { endpoint: string; status: number; lastLiveAt?: number; at: number }[])
    .filter((c) => c.endpoint.endsWith("/v1/global-metrics/quotes/latest"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.status, 401);
  assert.equal(calls[0]!.at, instant + 1_000);
  assert.equal(calls[0]!.lastLiveAt, instant);
});

test("provider failure is an ApiError without provider text; no CoinMarketCap endpoint answers 503 for global", async (t) => {
  const failing = build({ cmc: { fail: true } });
  const get = await start(t, createMarketCmcRouter(failing));
  const res = await get("/v1/market/global");
  assert.equal(res.status, 502);
  assert.equal(ApiErrorSchema.parse(res.body).error.code, "PROVIDER_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(res.body), /cmc-test-key|coinmarketcap/i);

  const base = build();
  const none = await start(t, createMarketCmcRouter({ ...base, globalEnabled: false }));
  const off = await none("/v1/market/global");
  assert.equal(off.status, 503);
  assert.equal(ApiErrorSchema.parse(off.body).error.code, "PROVIDER_NOT_CONFIGURED");
});

test("bad composite requests are rejected before any provider is called", async (t) => {
  const deps = build();
  const get = await start(t, createMarketCmcRouter(deps));
  for (const query of ["", "?mints=", "?mints=sol", "?mints=not-a-mint"]) {
    const res = await get(`/v1/market/composite${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(ApiErrorSchema.parse(res.body).error.code, "INVALID_REQUEST");
  }
  assert.deepEqual(deps.log.entries(), []);
});

test("createRouter: without a CoinMarketCap key global answers 503 and the log is empty", async (t) => {
  const core = { config: { rpcUrl: "http://127.0.0.1:1", rpcTimeoutMs: 1000 } } as never;
  const get = await start(t, createRouter(core, {}));
  assert.equal((await get("/v1/market/global")).status, 503);
  assert.deepEqual((await get("/v1/market/calls")).body, []);
});

test("createRouter: the G-M1 file decides which endpoints are called", async (t) => {
  const core = { config: { rpcUrl: "http://127.0.0.1:1", rpcTimeoutMs: 1000 } } as never;
  const dir = mkdtempSync(join(tmpdir(), "srv08-"));
  const gateFile = join(dir, "m1.json");
  writeFileSync(gateFile, JSON.stringify(GATE));
  const real = globalThis.fetch;
  const seen: string[] = [];
  const cmc = cmcFetch();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://pro-api.coinmarketcap.com/")) return real(input, init);
    seen.push(new URL(url).pathname);
    return cmc(input, init);
  }) as typeof globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const get = await start(t, createRouter(core, { CMC_API_KEY: CMC_SECRET, CMC_GATE_FILE: gateFile }));
  const res = await get("/v1/market/global");
  assert.equal(res.status, 200);
  assert.ok(seen.includes("/v1/global-metrics/quotes/latest"));
  const calls = (await get("/v1/market/calls")).body as { provider: string; endpoint: string; status: number }[];
  assert.deepEqual(calls.map((c) => new URL(c.endpoint).pathname), ["/v1/global-metrics/quotes/latest", "/v3/fear-and-greed/latest"]);
  assert.ok(calls.every((c) => c.provider === "cmc" && c.status === 200));

  // No gate file: a key alone enables nothing.
  const missing = await start(t, createRouter(core, { CMC_API_KEY: CMC_SECRET, CMC_GATE_FILE: join(dir, "absent.json") }));
  assert.equal((await missing("/v1/market/global")).status, 503);
  assert.deepEqual((await missing("/v1/market/calls")).body, []);
});

test("two identical composite requests inside the cache window make one provider call per provider", async (t) => {
  const clock = { t: instant };
  const deps = build({ clock, cg: 100.5 });
  const get = await start(t, createMarketCmcRouter(deps));
  assert.equal((await get("/v1/market/composite?mints=SOL")).status, 200);
  clock.t += 5_000;
  assert.equal((await get("/v1/market/composite?mints=SOL")).status, 200);
  assert.equal(deps.log.entries().filter((e) => e.provider === "cmc").length, 1);
  assert.equal(deps.log.entries().filter((e) => e.provider === "coingecko").length, 1);
});

test("createRouter: CoinGecko auto-detects pro plan once when COINGECKO_PLAN is unset", async (t) => {
  const core = { config: { rpcUrl: "http://127.0.0.1:1", rpcTimeoutMs: 1000 } } as never;
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1") return real(input, init);
    if (!url.hostname.endsWith("coingecko.com")) return json({}, 404);
    seen.push(url.href);
    if (url.pathname === "/api/v3/key") {
      assert.equal(url.origin, "https://pro-api.coingecko.com");
      assert.equal(new Headers(init?.headers).get("x-cg-pro-api-key"), CG_SECRET);
      return json({ plan: "Other", rate_limit_request_per_minute: 500 });
    }
    if (url.pathname === "/api/v3/simple/price") {
      assert.equal(url.origin, "https://pro-api.coingecko.com");
      return json({ solana: { usd: 101.25, last_updated_at: Math.floor(Date.now() / 1000) } });
    }
    return json({}, 404);
  }) as typeof globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });

  const get = await start(t, createRouter(core, { COINGECKO_API_KEY: CG_SECRET }));
  const res = await get("/v1/market/composite?mints=SOL");
  assert.equal(res.status, 200);
  const sol = (res.body as Record<string, CompositeReading>).SOL!;
  assert.equal(sol.source, "coingecko");
  assert.equal(sol.value, "101.25");
  assert.equal(seen.filter((u) => u.endsWith("/api/v3/key")).length, 1);
});
