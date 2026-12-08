/**
 * A local market server for the S17 check: the real CoinMarketCap adapter and call log of
 * @opensquadron/market behind a `/v1/market/calls` route that answers as apps/server's route does
 * (the last call per endpoint, `lastCalls` in routes/market-cmc/router.ts; a web file cannot import
 * server code, so the few lines are mirrored here). The provider's wire answers are replayed from the
 * adapter's saved responses instead of the network. No key, no call to any provider. Every
 * CoinMarketCap endpoint the adapter uses is called once, so the call list has a row, a time, a
 * status and a latency for each.
 *
 *   node apps/web/src/features/market/e2e/testsupport/local-server.ts --port 4191
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createCallLog, createCoinMarketCap } from "@opensquadron/market";
import type { CallLogEntry } from "@opensquadron/contracts";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const KNOWN_PAIR = "HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ";
const FIXTURES = new URL("../../../../../../../packages/market/src/cmc/fixtures/", import.meta.url);
const read = (name: string): string => readFileSync(new URL(`${name}.json`, FIXTURES), "utf8");
const BODIES: Record<string, string> = {
  "/v1/cryptocurrency/map": "map",
  "/v2/cryptocurrency/info": "info",
  "/v3/cryptocurrency/quotes/latest": "quotes-v3",
  "/v2/cryptocurrency/quotes/latest": "quotes",
  "/v1/global-metrics/quotes/latest": "global",
  "/v3/fear-and-greed/latest": "fear",
  "/v4/dex/spot-pairs/latest": "pairs",
  "/v4/dex/pairs/quotes/latest": "pairs",
};

const portFlag = process.argv.indexOf("--port");
const port = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : 4191;
const log = createCallLog();
// Each answer takes a short, different time, so latencies in the list are not all alike.
let n = 0;
const replay: typeof fetch = async (input) => {
  const path = new URL(String(input)).pathname;
  await new Promise((resolve) => setTimeout(resolve, 20 + 15 * (n++ % 5)));
  const name = BODIES[path];
  return name ? new Response(read(name)) : new Response("not served", { status: 403 });
};

const cmc = createCoinMarketCap({
  gate: JSON.parse(read("event-gate")),
  apiKey: "local-check",
  fetch: replay,
  pairs: [KNOWN_PAIR],
  onCall: log.record,
});
await cmc.prices(["SOL", SOL, USDC]);
await cmc.tokenInfo(USDC);
await cmc.global?.();
await cmc.pools(USDC);

/** The last call per provider endpoint, as the server's route lists it. */
function lastCalls(): CallLogEntry[] {
  return log.endpoints().map((row) => ({
    provider: row.provider,
    endpoint: row.endpoint,
    at: row.last.at,
    status: row.last.status,
    latencyMs: row.last.latencyMs,
    ...(row.lastLiveAt === undefined ? {} : { lastLiveAt: row.lastLiveAt }),
  }));
}

createServer((req, res) => {
  // The harness page is on another port; the list carries no credentials.
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url?.split("?")[0] !== "/v1/market/calls") {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(lastCalls()));
}).listen(port, "127.0.0.1", () => console.log(`market server on http://127.0.0.1:${port}`));
