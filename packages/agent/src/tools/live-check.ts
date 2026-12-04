/**
 * Live check of the tools against CoinGecko. Not part of the test run: it calls the real API.
 *
 *   COINGECKO_API_KEY=<key> COINGECKO_PLAN=<plan of the key, as createCoinGecko names it> \
 *   node packages/agent/src/tools/live-check.ts
 *
 * It reads live SOL and USDC prices and SOL pools, then sizes the options of the fixture treasury on those
 * readings, and prints the status, the sources and each option's figures. The key is read from the
 * environment only and is never printed. No transaction is built for a network and nothing is sent.
 */
import { createCoinGecko } from "@opensquadron/market";
import type { CoinGeckoOptions } from "@opensquadron/market";
import { runTools } from "./options.ts";
import * as F from "./fixtures/treasury.ts";

const apiKey = process.env.COINGECKO_API_KEY;
const plan = process.env.COINGECKO_PLAN as CoinGeckoOptions["plan"] | undefined;
if (!apiKey || !plan) throw new Error("set COINGECKO_API_KEY and COINGECKO_PLAN");

const coingecko = createCoinGecko({ plan, apiKey });
const result = await runTools({
  source: F.source([F.holding(F.SOL, "1000000000000"), F.holding(F.USDC_REF, "50000000000")]),
  multisig: F.MULTISIG,
  coingecko,
  policy: F.policy({ hedgeBandPct: [] }),
  swap: F.swapRoute().planner,
});
console.log("status:", result.status, "provider:", result.market.provider);
for (const r of result.reasons) console.log("reason:", r);
for (const i of result.inputs) console.log("input:", i.name, i.value, i.source, i.stale ? "stale" : "fresh", i.endpoint ? new URL(i.endpoint).origin : "");
for (const o of result.options) console.log("option:", o.id, JSON.stringify(o.effect));
if (result.market.provider !== "coingecko") process.exitCode = 1;
