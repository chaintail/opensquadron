import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallLogEntry, MarketData, Reading } from "@opensquadron/contracts";
import { createCoinMarketCap } from "./index.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEFAULT_LONG_TAIL_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

/** Keyed, read-only check. Never runs on import or as part of offline tests. */
export async function checkCoinMarketCap(provider: MarketData, longTailMint: string) {
  const prices = await provider.prices(["SOL", USDC, longTailMint]);
  for (const address of ["SOL", USDC, longTailMint]) {
    if (!prices[address] || prices[address].stale) throw new Error("CMC price coverage is incomplete or stale");
  }
  const tokenInfo = await provider.tokenInfo(USDC);
  const pools = await provider.pools(USDC);
  const global = provider.global ? await provider.global() : undefined;
  return { prices, tokenInfo, poolsCount: pools.length, global };
}

async function main(): Promise<void> {
  const started = performance.now();
  const output = resolve(process.argv[3] ?? "/tmp/MKT-02-cmc-live");
  const receiptPath = resolve(output, "receipt.json");
  const calls: CallLogEntry[] = [];
  const readings: Reading<unknown>[] = [];
  let status = "SKIP";
  let reason = "Requires --live and CMC_API_KEY";
  let usdcPrice: string | undefined;
  if (process.argv[2] === "--live" && process.env.CMC_API_KEY?.trim()) {
    try {
      const longTailMint = process.env.CMC_LONG_TAIL_MINT?.trim() || DEFAULT_LONG_TAIL_MINT;
      const gate = JSON.parse(await readFile(process.env.CMC_GATE_FILE ?? "proof/gates/m1.json", "utf8")) as unknown;
      const provider = createCoinMarketCap({
        gate,
        apiKey: process.env.CMC_API_KEY.trim(),
        minIntervalMs: 1500,
        onCall: (call) => calls.push(call),
        onReading: (reading) => readings.push(reading),
      });
      const summary = await checkCoinMarketCap(provider, longTailMint);
      usdcPrice = summary.prices[USDC]?.value;
      const staleNonSentiment = readings.some((reading) => reading.stale && !reading.endpoint?.includes("/v3/fear-and-greed/latest"));
      if (!calls.length || calls.some((call) => call.status !== 200) || staleNonSentiment || !usdcPrice) {
        throw new Error("CMC endpoint check failed");
      }
      status = "PASS";
      reason = "SOL, USDC and long-tail mint resolved with current readings; all calls returned 200";
    } catch {
      status = "FAIL";
      reason = "CMC check failed; inspect credential-free endpoint statuses in this receipt";
      process.exitCode = 1;
    }
  }
  await mkdir(output, { recursive: true });
  const receipt = JSON.stringify({ status, reason, ...(usdcPrice ? { usdcPrice } : {}), calls, readings, durationMs: Math.round(performance.now() - started) }, null, 2) + "\n";
  await writeFile(receiptPath, receipt);
  const sha = createHash("sha256").update(receipt).digest("hex");
  console.log(`${status} cmc-live count=${calls.length}${usdcPrice ? ` usdc=${usdcPrice}` : ""} sha=${sha} duration=${Math.round(performance.now() - started)}ms receipt=${receiptPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.log("FAIL cmc-live count=0 sha=none duration=0ms receipt=unwritten"); process.exitCode = 1; });
}
