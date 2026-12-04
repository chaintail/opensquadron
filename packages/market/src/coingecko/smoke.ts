import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { MarketData } from "@opensquadron/contracts";
import { PoolLiquiditySchema, PricePointSchema, ReadingExactSchema, TokenInfoSchema } from "@opensquadron/contracts";
import { createCoinGecko, detectCoinGeckoPlan, parseCoinGeckoPlan } from "./index.ts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Exercise the same MarketData surface callers use; no transactions or retries. */
export async function runSmoke(adapter: MarketData) {
  const prices = await adapter.prices(["SOL", USDC]);
  for (const key of ["SOL", USDC]) {
    ReadingExactSchema.parse(prices[key]);
    if (prices[key]!.stale) throw new Error("Smoke price is stale");
  }
  const pools = await adapter.pools(SOL);
  const pool = PoolLiquiditySchema.parse(pools[0]);
  const history = await adapter.history(USDC, "1D");
  if (history.length === 0) throw new Error("Smoke history is empty");
  history.forEach((point) => PricePointSchema.parse(point));
  const tokenInfo = TokenInfoSchema.parse(await adapter.tokenInfo(USDC));
  return { prices, pool, history, tokenInfo, attribution: adapter.attribution };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const start = performance.now();
  const receiptDir = process.argv[2] === "--live" ? process.argv[3] : undefined;
  const apiKey = process.env.COINGECKO_API_KEY?.trim();
  if (!process.argv.includes("--live") || !apiKey) {
    console.log("SKIP live-smoke calls=0 sha=none duration=0s receipt=none; requires --live [receipt-directory] and COINGECKO_API_KEY");
  } else {
    const directory = resolve(receiptDir ?? "/tmp/MKT-01-coingecko-live");
    const receipt = resolve(directory, "receipt.json");
    let calls = 0;
    const countedFetch: typeof globalThis.fetch = (input, init) => { calls++; return globalThis.fetch(input, init); };
    try {
      const explicit = parseCoinGeckoPlan(process.env.COINGECKO_PLAN);
      const plan = explicit ?? await detectCoinGeckoPlan({ apiKey, fetch: countedFetch });
      const result = await runSmoke(createCoinGecko({
        plan,
        apiKey,
        minIntervalMs: 1500,
        fetch: countedFetch,
      }));
      mkdirSync(directory, { recursive: true });
      const raw = JSON.stringify({ status: "PASS", plan, calls, result }, null, 2) + "\n";
      writeFileSync(receipt, raw, { mode: 0o600 });
      const sha = createHash("sha256").update(raw).digest("hex");
      console.log(`PASS live-smoke plan=${plan} calls=${calls} checks=5 sha=${sha} duration=${((performance.now() - start) / 1000).toFixed(1)}s receipt=${receipt}`);
    } catch (error) {
      mkdirSync(directory, { recursive: true });
      const reason = error instanceof Error && /^CoinGecko HTTP \d{3}$/.test(error.message)
        ? error.message : "Live read or contract validation failed; check plan permissions and key provisioning";
      const raw = JSON.stringify({ status: "FAIL", calls, reason }, null, 2) + "\n";
      writeFileSync(receipt, raw, { mode: 0o600 });
      const sha = createHash("sha256").update(raw).digest("hex");
      console.log(`FAIL live-smoke calls=${calls} sha=${sha} duration=${((performance.now() - start) / 1000).toFixed(1)}s receipt=${receipt}`);
      process.exitCode = 1;
    }
  }
}
