/**
 * Live check of the tools against the keyless market readers. Not part of the test run: it calls the real APIs.
 *
 *   node packages/agent/src/tools/live-check.ts
 *
 * It reads live SOL and USDC prices and SOL pools, then sizes the options of the fixture treasury on those
 * readings, and prints the status, the sources and each option's figures. No transaction is built for a
 * network and nothing is sent.
 */
import { createCompositeMarket, createDexScreener, createKeylessMarket } from "@opensquadron/market";
import { runTools } from "./options.ts";
import * as F from "./fixtures/treasury.ts";

const market = createCompositeMarket({ providers: [createKeylessMarket(), createDexScreener()] });
const result = await runTools({
  source: F.source([F.holding(F.SOL, "1000000000000"), F.holding(F.USDC_REF, "50000000000")]),
  multisig: F.MULTISIG,
  market,
  policy: F.policy({ hedgeBandPct: [] }),
  swap: F.swapRoute().planner,
});
console.log("status:", result.status);
for (const r of result.reasons) console.log("reason:", r);
for (const i of result.inputs) console.log("input:", i.name, i.value, i.source, i.stale ? "stale" : "fresh", i.endpoint ? new URL(i.endpoint).origin : "");
for (const o of result.options) console.log("option:", o.id, JSON.stringify(o.effect));
if (Object.keys(result.market.prices).length === 0) process.exitCode = 1;
