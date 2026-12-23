/**
 * Live check of the market routes against the real providers. Not part of the test run.
 *
 *   node apps/server/src/routes/market/live-check.ts
 *
 * Every provider here is keyless. Each route is called once, spaced at least 1.5 s apart.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { PoolLiquiditySchema, ReadingExactSchema } from "@opensquadron/contracts";
import { errorHandler } from "../../core/errors.ts";
import { loadConfig } from "../../core/index.ts";
import type { CoreServices } from "../../core/index.ts";
import { createRouter } from "./index.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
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

await check("prices SOL,USDC", `/prices?mints=SOL,${USDC}`, (body) => {
  const readings = body as Record<string, unknown>;
  for (const key of ["SOL", USDC]) {
    const reading = ReadingExactSchema.parse(readings[key]);
    if (!reading.endpoint) throw new Error(`no endpoint on ${key}`);
    results.push(`  ${key}: ${reading.value} from ${reading.source}, observed ${new Date(reading.observedAt).toISOString()}, stale ${reading.stale}`);
  }
});
await check("pools USDC", `/pools?mint=${USDC}`, (body) => {
  const rows = (body as unknown[]).map((row) => PoolLiquiditySchema.parse(row));
  if (rows.length === 0) throw new Error("no pools");
});

server.closeAllConnections();
server.close();
console.log(results.join("\n"));
process.exitCode = results.some((line) => line.startsWith("FAIL")) ? 1 : 0;
