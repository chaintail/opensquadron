import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import express from "express";
import { ApiErrorSchema, PoolLiquiditySchema, ReadingExactSchema } from "@opensquadron/contracts";
import type { Exact, Reading } from "@opensquadron/contracts";
import { createDexScreener, createKeylessMarket } from "@opensquadron/market";
import { errorHandler } from "../../core/errors.ts";
import { createRouter } from "./index.ts";
import { createMarketRouter, MAX_PRICE_MINTS } from "./market.ts";
import type { MarketRouterDeps } from "./market.ts";

const instant = Date.parse("2026-12-04T12:00:00.000Z");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";

/** DexScreener pools on a response shaped like the provider's. */
function pools(calls: string[] = [], fail = false) {
  const pair = { chainId: "solana", dexId: "raydium", pairAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
    baseToken: { address: WSOL }, quoteToken: { address: USDC }, volume: { h24: 98765.4321 }, liquidity: { usd: 1234567.89 } };
  return createDexScreener({ now: () => instant, fetch: async (input) => {
    calls.push(String(input));
    return fail ? new Response("upstream detail", { status: 503 }) : Response.json([pair]);
  } });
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

const keyless = (calls: string[], fail = false) =>
  createKeylessMarket({ jupiter: { fetch: jupiterFetch(calls, fail), now: () => instant } });

test("prices come from the keyless readers with source, observation time and endpoint", async (t) => {
  const jup: string[] = [];
  const get = await start(t, { pools: pools(), keyless: keyless(jup) });
  const { status, body } = await get(`/v1/market/prices?mints=SOL,${USDC}`);
  assert.equal(status, 200);
  const out = body as Record<string, Reading<Exact>>;
  assert.equal(ReadingExactSchema.parse(out.SOL).source, "jupiter");
  assert.equal(out.SOL?.value, "150.1");
  assert.equal(out.SOL?.observedAt, instant);
  assert.equal(out.SOL?.stale, false);
  assert.equal(out[USDC]?.value, "0.9999");
  assert.match(out.SOL?.endpoint ?? "", /^https:\/\/lite-api\.jup\.ag\/price\/v3/);
  assert.equal(jup.length, 1);
});

test("the same prices are asked once within the cache window, and a failure is asked again", async (t) => {
  const jup: string[] = [];
  let time = instant;
  let fail = false;
  const jupiter = jupiterFetch(jup), down = jupiterFetch(jup, true);
  const get = await start(t, { pools: pools(), keyless: createKeylessMarket({ jupiter: { fetch: (url) => (fail ? down(url) : jupiter(url)), now: () => time } }), now: () => time });
  await get(`/v1/market/prices?mints=SOL,${USDC}`);
  time += 14_999;
  const again = await get(`/v1/market/prices?mints=${USDC},SOL`);
  assert.equal((again.body as Record<string, Reading<Exact>>).SOL?.observedAt, instant);
  assert.equal(jup.length, 1);
  time += 1;
  fail = true;
  assert.equal((await get(`/v1/market/prices?mints=SOL,${USDC}`)).status, 502);
  fail = false;
  assert.equal((await get(`/v1/market/prices?mints=SOL,${USDC}`)).status, 200);
  assert.equal(jup.length, 3);
});

test("mints no provider prices are left out", async (t) => {
  const get = await start(t, { pools: pools(), keyless: keyless([]) });
  const { status, body } = await get("/v1/market/prices?mints=11111111111111111111111111111111");
  assert.equal(status, 200);
  assert.deepEqual(body, {});
});

test("when every provider fails the answer is an ApiError without provider text", async (t) => {
  const get = await start(t, { pools: pools(), keyless: keyless([], true) });
  const res = await get("/v1/market/prices?mints=SOL");
  assert.equal(res.status, 502);
  const error = ApiErrorSchema.parse(res.body);
  assert.equal(error.error.code, "PROVIDER_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(res.body), /jup\.ag|503/i);
});

test("bad price requests are rejected before any provider is called", async (t) => {
  const jup: string[] = [];
  const get = await start(t, { pools: pools(), keyless: keyless(jup) });
  const tooMany = Array.from({ length: MAX_PRICE_MINTS + 1 }, (_, i) => `${"1".repeat(32 - String(i).length)}${i}`).join(",");
  for (const query of ["", "?mints=", "?mints=sol", "?mints=SOL,,USDC", "?mints=not-a-mint", "?mints=SOL&mints=SOL", `?mints=${tooMany}`]) {
    const res = await get(`/v1/market/prices${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(ApiErrorSchema.parse(res.body).error.code, "INVALID_REQUEST");
  }
  assert.equal(jup.length, 0);
});

test("pools return the contract shape with their source", async (t) => {
  const calls: string[] = [];
  const get = await start(t, { pools: pools(calls), keyless: keyless([]) });
  const { status, body } = await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(status, 200);
  const [row] = PoolLiquiditySchema.array().parse(body);
  assert.deepEqual([row?.dex, row?.reserveUsd, row?.source, row?.observedAt], ["raydium", "1234567.89", "dexscreener", instant]);
  await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(calls.length, 1);
});

test("pools reject bad input, and a provider failure never forwards its text", async (t) => {
  const calls: string[] = [];
  const get = await start(t, { pools: pools(calls, true), keyless: keyless([]) });
  for (const path of ["/v1/market/pools", "/v1/market/pools?mint=SOL", "/v1/market/pools?mint=x"]) {
    assert.equal((await get(path)).status, 400, path);
  }
  assert.equal(calls.length, 0);
  const res = await get(`/v1/market/pools?mint=${USDC}`);
  assert.equal(res.status, 502);
  assert.equal(ApiErrorSchema.parse(res.body).error.code, "PROVIDER_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(res.body), /upstream detail|dexscreener/i);
});

test("the router factory needs no key and serves prices and pools only", () => {
  const core = { config: { rpcUrl: "https://rpc.invalid", rpcTimeoutMs: 1000 } } as unknown as Parameters<typeof createRouter>[0];
  const paths = createRouter(core).stack.map((layer) => (layer as { route?: { path: string } }).route?.path);
  assert.deepEqual(paths, ["/market/prices", "/market/pools"]);
});
