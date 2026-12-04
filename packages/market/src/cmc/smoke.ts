import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallLogEntry, MarketData, Reading } from "@opensquadron/contracts";
import { createCoinMarketCap } from "./index.ts";

/** Keyed, read-only check. Never runs on import or as part of offline tests. */
export async function checkCoinMarketCap(provider: MarketData, longTailMint: string): Promise<void> {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const prices = await provider.prices(["SOL", usdc, longTailMint]);
  for (const address of ["SOL", usdc, longTailMint]) {
    if (!prices[address] || prices[address].stale) throw new Error("CMC price coverage is incomplete or stale");
  }
  await provider.tokenInfo(usdc);
  await provider.pools(usdc);
  if (provider.global) await provider.global();
}

async function main(): Promise<void> {
  const started = performance.now();
  const output = resolve(process.argv[3] ?? "/tmp/MKT-02-cmc-live");
  const receiptPath = resolve(output, "receipt.json");
  const calls: CallLogEntry[] = [];
  const readings: Reading<unknown>[] = [];
  let status = "SKIP";
  let reason = "Requires --live, CMC_API_KEY and CMC_LONG_TAIL_MINT";
  if (process.argv[2] === "--live" && process.env.CMC_API_KEY && process.env.CMC_LONG_TAIL_MINT) {
    try {
      const gate = JSON.parse(await readFile(process.env.CMC_GATE_FILE ?? "proof/gates/m1.json", "utf8")) as unknown;
      const provider = createCoinMarketCap({ gate, apiKey: process.env.CMC_API_KEY, onCall: (call) => calls.push(call), onReading: (reading) => readings.push(reading) });
      await checkCoinMarketCap(provider, process.env.CMC_LONG_TAIL_MINT);
      if (!calls.length || calls.some((call) => call.status !== 200) || readings.some((reading) => reading.stale)) throw new Error("CMC endpoint check failed");
      status = "PASS";
      reason = "All requested readings are current; all calls returned 200";
    } catch {
      status = "FAIL";
      reason = "CMC check failed; inspect credential-free endpoint statuses in this receipt";
      process.exitCode = 1;
    }
  }
  await mkdir(output, { recursive: true });
  const receipt = JSON.stringify({ status, reason, calls, readings, durationMs: Math.round(performance.now() - started) }, null, 2) + "\n";
  await writeFile(receiptPath, receipt);
  const sha = createHash("sha256").update(receipt).digest("hex");
  console.log(`${status} cmc-live count=${calls.length} sha=${sha} duration=${Math.round(performance.now() - started)}ms receipt=${receiptPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.log("FAIL cmc-live count=0 sha=none duration=0ms receipt=unwritten"); process.exitCode = 1; });
}
