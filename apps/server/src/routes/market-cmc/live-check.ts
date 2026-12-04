/**
 * Live check of the CoinMarketCap market routes. Not part of the test run.
 *
 *   CMC_API_KEY=... [CMC_GATE_FILE=proof/gates/m1.json] node apps/server/src/routes/market-cmc/live-check.ts
 *
 * The key is read from the environment and never printed. Without a key nothing is called.
 * With a key it asks for SOL composite prices and global metrics once each, then lists the call log.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { CallLogEntrySchema, GlobalMetricsSchema } from "@opensquadron/contracts";
import { errorHandler } from "../../core/errors.ts";
import { loadConfig } from "../../core/index.ts";
import type { CoreServices } from "../../core/index.ts";
import { createRouter } from "./index.ts";

if (!process.env.CMC_API_KEY?.trim()) {
  console.log("SKIP market-cmc live check (no CMC_API_KEY)");
  process.exit(0);
}

const config = loadConfig({ PORT: "1", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "http://localhost", ...(process.env.RPC_URL ? { RPC_URL: process.env.RPC_URL } : {}) });
const app = express();
app.use("/v1", createRouter({ config } as unknown as CoreServices));
app.use(errorHandler);
const server = createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/market`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const results: string[] = [];
let first = true;
async function check(name: string, path: string, verify: (body: unknown) => void) {
  if (!first) await sleep(1600);
  first = false;
  try {
    const res = await fetch(base + path);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    verify(await res.json());
    results.push(`PASS ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error instanceof Error ? error.message : "failed"}`);
  }
}

await check("composite SOL", "/composite?mints=SOL", (body) => {
  const sol = (body as Record<string, { value?: string; source?: string }>).SOL;
  if (!sol?.value || sol.source !== "cmc") throw new Error(`expected cmc SOL reading, got ${sol?.source ?? "none"}`);
});
await check("global", "/global", (body) => { GlobalMetricsSchema.parse(body); });
await check("calls", "/calls", (body) => {
  const calls = (body as unknown[]).map((c) => CallLogEntrySchema.parse(c));
  if (!calls.some((c) => c.provider === "cmc" && c.status === 200)) throw new Error("no live CoinMarketCap call listed");
  for (const c of calls) results.push(`  ${c.provider} ${c.endpoint} status ${c.status} latency ${c.latencyMs} ms`);
});

console.log(results.join("\n"));
await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
process.exit(results.some((r) => r.startsWith("FAIL")) ? 1 : 0);
