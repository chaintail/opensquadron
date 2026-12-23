import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PoolLiquiditySchema } from "@opensquadron/contracts";
import { createDexScreener } from "@opensquadron/market";

const AT = 1798056469000;
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BODY = readFileSync(new URL("./fixtures/token-pairs.json", import.meta.url), "utf8");

function reader(options: { body?: () => string; status?: () => number; rateLimitPerMinute?: number } = {}) {
  let t = AT;
  const calls: string[] = [];
  const sleeps: number[] = [];
  const market = createDexScreener({
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    fetch: async (input, init) => {
      calls.push(String(input));
      assert.deepEqual(init?.headers, { accept: "application/json" });
      return new Response(options.body?.() ?? BODY, { status: options.status?.() ?? 200 });
    },
    ...(options.rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute: options.rateLimitPerMinute }),
  });
  return { market, calls, sleeps, advance: (ms: number) => { t += ms; } };
}

test("pools keep the exact figures of the response and name their source", async () => {
  const { market, calls } = reader();
  const pools = PoolLiquiditySchema.array().parse(await market.pools(SOL));
  assert.deepEqual(calls, [`https://api.dexscreener.com/token-pairs/v1/solana/${SOL}`]);
  assert.equal(pools.length, 2);
  assert.deepEqual(pools[0], {
    pool: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", dex: "orca", baseMint: SOL, quoteMint: USDC,
    reserveUsd: "15173338.22", volume24hUsd: "53254003.69", source: "dexscreener", observedAt: AT,
  });
});

test("a pool with unknown depth or volume is left out, and a true zero is kept", async () => {
  const rows = JSON.parse(BODY) as Record<string, unknown>[];
  const pair = rows[0]!;
  const body = JSON.stringify([
    { ...pair, liquidity: undefined }, { ...pair, liquidity: null }, { ...pair, liquidity: { base: 1 } }, { ...pair, volume: {} },
    { ...pair, volume: { h24: 0 }, liquidity: { usd: 1.5e-7 } },
  ]);
  const pools = await reader({ body: () => body }).market.pools(SOL);
  assert.deepEqual(pools.map((p) => [p.reserveUsd, p.volume24hUsd]), [["0.00000015", "0"]]);
});

test("a pair of another token or chain, an API error and a bad mint are failures, not empty answers", async () => {
  await assert.rejects(reader().market.pools("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"), /pair mismatch/);
  await assert.rejects(reader({ body: () => BODY.replace('"solana"', '"base"') }).market.pools(SOL), /pair mismatch/);
  await assert.rejects(reader({ status: () => 429 }).market.pools(SOL), /DexScreener HTTP 429/);
  const bad = reader();
  await assert.rejects(bad.market.pools("not-a-mint"), /Invalid Solana mint/);
  assert.equal(bad.calls.length, 0);
});

test("an answer is shared and reused for 30 seconds; a failure is asked again", async () => {
  let status = 200;
  const r = reader({ status: () => status });
  await Promise.all([r.market.pools(SOL), r.market.pools(SOL)]);
  r.advance(29_999);
  const cached = await r.market.pools(SOL);
  assert.equal(cached[0]!.observedAt, AT);
  assert.equal(r.calls.length, 1);
  r.advance(1);
  status = 500;
  await assert.rejects(r.market.pools(SOL), /HTTP 500/);
  status = 200;
  assert.equal((await r.market.pools(SOL)).length, 2);
  assert.equal(r.calls.length, 3);
});

test("a request over the rate waits for the oldest one to leave the minute", async () => {
  const r = reader({ rateLimitPerMinute: 2 });
  await r.market.pools(SOL);
  r.advance(10_000);
  await assert.rejects(r.market.pools(USDC.replace("E", "F")), /pair mismatch/);
  assert.deepEqual(r.sleeps, []);
  await assert.rejects(r.market.pools(USDC.replace("E", "G")), /pair mismatch/);
  assert.deepEqual(r.sleeps, [50_000]);
});
