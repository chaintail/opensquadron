import { lstatSync } from "node:fs";
import { checkEndpointPair } from "../../packages/solana/src/domains.ts";
import { check, endpoint, Fault, json, readConfig, record, request, sha, type Transport } from "../uptime/http.ts";

// These mirror the browser network check and Solana clock limits without loading the wallet or SDK.
// Offline tests check for drift against the sources and proxy read allowlist.
export const genesis = {
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
} as const;
export const maxSlotGap = 150;
export const maxTimeGap = 150;
export const reads = ["getGenesisHash", "getHealth", "getSlot", "getBlockTime"] as const;
export type Network = keyof typeof genesis;
export type Side = { ok: boolean; code: string; calls: number; elapsedMs: number; slot?: number; blockTime?: number };
export type Report = { schema: "rpc/1"; observedAt: number; network: Network; profile: string;
  primary: Side; secondary: Side; ok: boolean; code: string; slotGap?: number; timeGap?: number };

export function config(raw: unknown) {
  check(record(raw) && Object.keys(raw).every(k => ["network", "primary", "secondary"].includes(k))
    && (raw.network === "mainnet-beta" || raw.network === "devnet"));
  const primary = endpoint(raw.primary, true);
  const secondary = endpoint(raw.secondary, true);
  const pair = checkEndpointPair(primary, secondary);
  check(pair.ok && !pair.domains.every(d => d === "localhost" || d === "[::1]" || d.startsWith("127.")),
    "independent-hosts");
  // Profile excludes paths and query parameters that may carry provider credentials.
  const profile = sha(JSON.stringify([raw.network, new URL(primary).origin, new URL(secondary).origin]));
  return { network: raw.network as Network, primary, secondary, profile };
}

async function observeSide(url: string, network: Network, fetcher: Transport, signal: AbortSignal,
  now: () => number): Promise<Side> {
  const start = performance.now();
  const elapsed = () => Math.ceil(performance.now() - start);
  let calls = 0;
  async function read(method: typeof reads[number], params: unknown[] = []) {
    signal.throwIfAborted();
    const id = ++calls;
    const rpc = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const reply = json(await request(url, "json", { signal, fetcher, rpc }));
    check(record(reply) && reply.jsonrpc === "2.0" && reply.id === id, "invalid-reply");
    if ("error" in reply) {
      const err = reply.error;
      if (record(err) && err.code === 429) throw new Fault("rate-limited");
      throw new Fault("rpc-error");
    }
    check("result" in reply, "invalid-reply");
    return reply.result;
  }
  try {
    check(await read("getGenesisHash") === genesis[network], "wrong-cluster");
    check(await read("getHealth") === "ok", "unhealthy");
    const slot = await read("getSlot", [{ commitment: "finalized" }]);
    check(typeof slot === "number" && Number.isSafeInteger(slot) && slot > 0, "invalid-slot");
    const blockTime = await read("getBlockTime", [slot]);
    check(typeof blockTime === "number" && Number.isSafeInteger(blockTime) && blockTime > 0, "invalid-block-time");
    const age = Math.floor(now() / 1000) - blockTime;
    check(age <= maxTimeGap && age >= -30, "stale-or-future");
    return { ok: true, code: "ok", calls, elapsedMs: elapsed(), slot, blockTime };
  } catch (error) {
    const code = signal.aborted ? "timeout" : error instanceof Fault ? error.message : "unreachable";
    return { ok: false, code, calls, elapsedMs: elapsed() };
  }
}

export async function inspectPair(input: unknown, fetcher: Transport = fetch, signal = AbortSignal.timeout(12_000),
  now = Date.now): Promise<Report> {
  const targets = config(input);
  const observedAt = now();
  const [primary, secondary] = await Promise.all([
    observeSide(targets.primary, targets.network, fetcher, signal, now),
    observeSide(targets.secondary, targets.network, fetcher, signal, now),
  ]);
  const report: Report = { schema: "rpc/1", observedAt, network: targets.network, profile: targets.profile,
    primary, secondary, ok: false, code: "provider-failed" };
  if (primary.ok && secondary.ok) {
    report.slotGap = Math.abs(primary.slot! - secondary.slot!);
    report.timeGap = Math.abs(primary.blockTime! - secondary.blockTime!);
    report.code = report.slotGap > maxSlotGap ? "slot-disagreement" : report.timeGap > maxTimeGap ? "time-disagreement" : "ok";
    report.ok = report.code === "ok";
  }
  return report;
}

if (import.meta.main) {
  try {
    const [option, file, ...extra] = process.argv.slice(2);
    check(option === "--probe" && file && !extra.length);
    const info = lstatSync(file);
    check(info.isFile() && info.uid === process.geteuid?.() && !(info.mode & 0o077), "private-config");
    const result = await inspectPair(readConfig(file));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Fault ? error.message : "configuration" }));
    process.exitCode = 2;
  }
}
