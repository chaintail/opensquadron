/**
 * Live check of the intelligence route against a rehearsal proposal. Not part of the test run.
 *
 *   INTEL_MULTISIG=<multisig> INTEL_INDEX=<proposal index> CMC_API_KEY=... [COINGECKO_API_KEY=...] \
 *     [RPC_URL=...] [READ_RPC_SECONDARY=...] node apps/server/src/routes/intel/live-check.ts
 *
 * Keys and endpoints are read from the environment and never printed. Without INTEL_MULTISIG, INTEL_INDEX and
 * CMC_API_KEY nothing is called. With them it asks the route for the findings of that proposal once, validates the
 * answer against the Finding schema and prints each check with its verdict and the providers behind it.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { FindingSchema } from "@opensquadron/contracts";
import { errorHandler } from "../../core/errors.ts";
import { loadConfig } from "../../core/index.ts";
import type { CoreServices } from "../../core/index.ts";
import { createRouter } from "./index.ts";

const multisig = process.env.INTEL_MULTISIG?.trim();
const index = process.env.INTEL_INDEX?.trim();
if (!multisig || !index || !process.env.CMC_API_KEY?.trim()) {
  console.log("SKIP intel live check (needs INTEL_MULTISIG, INTEL_INDEX and CMC_API_KEY)");
  process.exit(0);
}

const config = loadConfig({ PORT: "1", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "http://localhost", ...(process.env.RPC_URL ? { RPC_URL: process.env.RPC_URL } : {}) });
const app = express();
app.use("/v1", createRouter({ config } as unknown as CoreServices));
app.use(errorHandler);
const server = createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

let failed = false;
try {
  const res = await fetch(`${base}/squadrons/${encodeURIComponent(multisig)}/proposals/${encodeURIComponent(index)}/intel`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const findings = FindingSchema.array().parse(await res.json());
  console.log(`PASS ${findings.length} findings validate against the schema`);
  for (const f of findings) console.log(`  ${f.check} ${f.verdict}${f.code ? ` ${f.code}` : ""} sources: ${[...new Set(f.sources.map((s) => s.source))].join(",") || "none"}`);
  const providers = new Set(findings.flatMap((f) => f.sources.map((s) => s.source)));
  if (!providers.has("cmc")) { console.log("  note: no CoinMarketCap reading in these findings (the proposal may have no swap or perp order)"); }
} catch (error) {
  failed = true;
  console.log(`FAIL intel route: ${error instanceof Error ? error.message : "failed"}`);
}
await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
process.exit(failed ? 1 : 0);
