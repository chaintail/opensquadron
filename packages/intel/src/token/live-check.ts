/**
 * Live check for token security and holder-concentration checks (INT-03).
 * Exercises:
 *   - Two independent public Solana RPC endpoints via SolanaRpc.readVerified
 *   - CoinGecko paid-tier onchainTokenInfo (+ pools & poolDetail on BONK), gated by proof/gates/m2.json
 *   - CoinMarketCap /v1/dex/security/detail, /v1/dex/holders/list, /v1/dex/holders/count, gated by proof/gates/m1.json
 *
 * Usage:
 *   set -a; . /path/to/cmc.env; . /path/to/coingecko.env; set +a
 *   COINGECKO_PLAN=pro node packages/intel/src/token/live-check.ts --live /tmp/INT-03-live
 *
 * Without --live and credentials, prints SKIP and makes zero requests.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallLogEntry } from "@opensquadron/contracts";
import { FindingSchema } from "@opensquadron/contracts";
import { createCoinGecko, parseCoinGeckoPlan } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { createCmcTokenClient, inspectToken } from "./index.ts";

const RPC_ENDPOINTS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
];

const SUBJECTS = [
  { label: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", includePoolDetail: false },
  { label: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", includePoolDetail: true },
  { label: "BERN", mint: "CKfatsPMUf8SkiURsDXs7eK6GWb4Jsd6UDbs7twMCWxo", includePoolDetail: false },
] as const;

async function main(): Promise<void> {
  const started = performance.now();
  const live = process.argv.includes("--live");
  const outArg = process.argv.find((arg, i) => i >= 2 && arg !== "--live" && process.argv[i - 1] === "--live");
  const outDir = resolve(outArg ?? "/tmp/INT-03-live");
  const receiptPath = resolve(outDir, "receipt.json");

  const cmcKey = process.env.CMC_API_KEY?.trim() ?? "";
  const cgKey = process.env.COINGECKO_API_KEY?.trim() ?? "";
  if (!live || !cmcKey || !cgKey) {
    console.log("SKIP token-live calls=0 sha=none duration=0ms receipt=none; requires --live [dir], CMC_API_KEY and COINGECKO_API_KEY");
    return;
  }

  const plan = parseCoinGeckoPlan(process.env.COINGECKO_PLAN) ?? "pro";
  if (plan !== "pro") {
    throw new Error("Live check requires COINGECKO_PLAN=pro");
  }

  const m1Gate = JSON.parse(await readFile(process.env.CMC_GATE_FILE ?? "proof/gates/m1.json", "utf8")) as unknown;
  const m2Gate = JSON.parse(await readFile(process.env.COINGECKO_GATE_FILE ?? "proof/gates/m2.json", "utf8")) as unknown;

  const cmcCalls: CallLogEntry[] = [];
  let cgCalls = 0;
  const countedCgFetch: typeof globalThis.fetch = (input, init) => {
    cgCalls++;
    return globalThis.fetch(input, init);
  };

  const rpc = new SolanaRpc(RPC_ENDPOINTS);
  const coingecko = createCoinGecko({
    plan,
    apiKey: cgKey,
    minIntervalMs: 1600,
    timeoutMs: 20_000,
    fetch: countedCgFetch,
  });
  const cmc = createCmcTokenClient({
    gate: m1Gate,
    apiKey: cmcKey,
    minIntervalMs: 1600,
    timeoutMs: 20_000,
    onCall: (entry) => cmcCalls.push(entry),
  });

  const results: {
    label: string;
    mint: string;
    chainStatus: string;
    programKind?: string;
    freezeAuthority?: string;
    mintAuthority?: string;
    extensions?: string[];
    security: { verdict: string; code?: string; reason?: string; reasons?: string };
    holders: { verdict: string; code?: string; top10HolderPct?: string; holderCount?: string; reason?: string };
    findings: ReturnType<typeof FindingSchema.parse>[];
  }[] = [];

  for (const subject of SUBJECTS) {
    const inspection = await inspectToken({
      mint: subject.mint,
      rpc,
      coingecko,
      coingeckoGate: m2Gate,
      cmc,
      includePoolDetail: subject.includePoolDetail,
      maxAgeMs: 120_000,
    });
    const parsed = inspection.findings.map((f) => FindingSchema.parse(f));
    const sec = parsed[0]!;
    const hol = parsed[1]!;
    const chainMint = inspection.chain.status === "ok" ? inspection.chain.mint : undefined;
    results.push({
      label: subject.label,
      mint: subject.mint,
      chainStatus: inspection.chain.status,
      ...(chainMint ? {
        programKind: chainMint.programKind,
        freezeAuthority: chainMint.freezeAuthority ?? "none",
        mintAuthority: chainMint.mintAuthority ?? "none",
        extensions: chainMint.extensions.names,
      } : {}),
      security: {
        verdict: sec.verdict,
        ...(sec.code ? { code: sec.code } : {}),
        ...(sec.inputs.reason ? { reason: sec.inputs.reason } : {}),
        ...(sec.inputs.reasons ? { reasons: sec.inputs.reasons } : {}),
      },
      holders: {
        verdict: hol.verdict,
        ...(hol.code ? { code: hol.code } : {}),
        ...(hol.inputs.top10HolderPct ? { top10HolderPct: hol.inputs.top10HolderPct } : {}),
        ...(hol.inputs.holderCount ? { holderCount: hol.inputs.holderCount } : {}),
        ...(hol.inputs.reason ? { reason: hol.inputs.reason } : {}),
      },
      findings: parsed,
    });
    console.log(
      `${subject.label}: chain=${inspection.chain.status}(${chainMint?.programKind ?? "-"}) `
      + `security=${sec.verdict}(${sec.code ?? "ok"}${sec.inputs.reason ? `:${sec.inputs.reason}` : ""}) `
      + `holders=${hol.verdict}(top10=${hol.inputs.top10HolderPct ?? "-"}%${hol.inputs.reason ? `:${hol.inputs.reason}` : ""})`,
    );
  }

  const usdc = results.find((r) => r.label === "USDC");
  const bern = results.find((r) => r.label === "BERN");
  const allChainsVerified = results.every((r) => r.chainStatus === "ok");
  const ok = allChainsVerified
    && usdc?.security.verdict === "review"
    && usdc.security.code === "TOKEN_SECURITY"
    && bern?.security.verdict === "review"
    && bern.security.code === "TOKEN_SECURITY";

  const receipt = JSON.stringify({
    status: ok ? "PASS" : "FAIL",
    plan,
    rpcEndpoints: RPC_ENDPOINTS,
    cmcCallsCount: cmcCalls.length,
    cgCallsCount: cgCalls,
    cmcCalls,
    results,
    durationMs: Math.round(performance.now() - started),
  }, null, 2) + "\n";

  if (receipt.includes(cmcKey) || receipt.includes(cgKey)) {
    throw new Error("Refusing to write receipt containing credential");
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(receiptPath, receipt, { mode: 0o600 });
  const sha = createHash("sha256").update(receipt).digest("hex");
  console.log(
    `${ok ? "PASS" : "FAIL"} token-live cmcCalls=${cmcCalls.length} cgCalls=${cgCalls} `
    + `sha=${sha} duration=${Math.round(performance.now() - started)}ms receipt=${receiptPath}`,
  );
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const label = error instanceof Error ? error.name : "Error";
    console.log(`FAIL token-live error=${label}`);
    process.exitCode = 1;
  });
}
