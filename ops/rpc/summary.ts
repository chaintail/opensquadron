import { lstatSync, readFileSync } from "node:fs";
import { check, record } from "../uptime/http.ts";
import { maxSlotGap, maxTimeGap, type Report, type Side } from "./check.ts";

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
function valid(value: unknown): asserts value is Side {
  check(record(value) && typeof value.ok === "boolean" && typeof value.code === "string"
    && value.ok === (value.code === "ok") && count(value.calls) && value.calls <= 4
    && count(value.elapsedMs), "side");
  if (value.ok) check(value.calls === 4 && count(value.slot) && value.slot > 0
    && count(value.blockTime) && value.blockTime > 0, "side");
}

function stats(samples: Report[], which: "primary" | "secondary") {
  let previous: { slot: number; at: number } | undefined;
  let stalled = 0;
  let regressed = 0;
  const sides = samples.map(row => {
    const side = row[which];
    if (side.ok) {
      if (previous && side.slot! < previous.slot) regressed++;
      if (previous && side.slot === previous.slot && row.observedAt - previous.at >= 60_000) stalled++;
      if (previous?.slot !== side.slot) previous = { slot: side.slot!, at: row.observedAt };
    }
    return side;
  });
  const successful = sides.filter(s => s.ok).map(s => s.elapsedMs).sort((a, b) => a - b);
  const percentile = (fraction: number) => successful[Math.ceil(fraction * successful.length) - 1] ?? null;
  return {
    passed: successful.length, failed: sides.length - successful.length,
    calls: sides.reduce((n, s) => n + s.calls, 0),
    throttled: sides.filter(s => s.code === "rate-limited").length,
    timeouts: sides.filter(s => s.code === "timeout").length,
    wrongCluster: sides.filter(s => s.code === "wrong-cluster").length,
    stalled, regressed, successfulP50Ms: percentile(0.5), successfulP95Ms: percentile(0.95),
  };
}

export function summarize(lines: unknown[]) {
  check(lines.length > 0 && lines.length <= 4096, "window");
  const samples: Report[] = [];
  for (const value of lines) {
    const last = samples.at(-1);
    check(record(value) && value.schema === "rpc/1" && typeof value.profile === "string" && /^[a-f0-9]{64}$/.test(value.profile)
      && (value.network === "mainnet-beta" || value.network === "devnet")
      && count(value.observedAt) && value.observedAt > 0 && typeof value.ok === "boolean", "report");
    check(!last || (value.observedAt > last.observedAt && last.profile === value.profile
      && last.network === value.network), "mixed-or-out-of-order");
    valid(value.primary);
    valid(value.secondary);
    const { primary, secondary } = value;
    const agree = primary.ok && secondary.ok && Math.abs(primary.slot! - secondary.slot!) <= maxSlotGap
      && Math.abs(primary.blockTime! - secondary.blockTime!) <= maxTimeGap;
    check(value.ok === agree, "inconsistent-report");
    samples.push(value as unknown as Report);
  }
  const primary = stats(samples, "primary");
  const secondary = stats(samples, "secondary");
  const passed = samples.filter(row => row.ok).length;
  return { schema: "rpc-window/1", network: samples[0]!.network, profile: samples[0]!.profile,
    from: samples[0]!.observedAt, through: samples.at(-1)!.observedAt, samples: samples.length,
    passed, failed: samples.length - passed, primary, secondary,
    ok: passed === samples.length && !primary.stalled && !primary.regressed && !secondary.stalled && !secondary.regressed };
}

if (import.meta.main) {
  try {
    const [file, ...extra] = process.argv.slice(2);
    check(file && !extra.length);
    const info = lstatSync(file);
    check(info.isFile() && info.size > 0 && info.size <= 4 * 1024 ** 2);
    const rows = readFileSync(file, "utf8").trim().split(/\r?\n/);
    check(rows.length <= 4096);
    const report = summarize(rows.map(s => JSON.parse(s)));
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({ ok: false, error: "invalid-window" }));
    process.exitCode = 2;
  }
}
