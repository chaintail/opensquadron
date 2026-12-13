import { assess, digest, fresh, minute, pinned, plan, type Plan } from "../deployment/release.ts";
import { check, Fault, readConfig, record } from "../uptime/http.ts";

export interface Policy {
  schema: "drill/1";
  action: "restart" | "rollback";
  change: Plan;
  volumeSha256: string;
  recoveryLimitMs: number;
  stabilityMs: number;
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
export function policy(raw: unknown): Policy {
  check(record(raw) && raw.schema === "drill/1" && (raw.action === "restart" || raw.action === "rollback")
    && digest(raw.volumeSha256) && positive(raw.stabilityMs) && positive(raw.recoveryLimitMs), "policy");
  return { schema: raw.schema, action: raw.action, change: plan(raw.change), volumeSha256: raw.volumeSha256,
    recoveryLimitMs: raw.recoveryLimitMs, stabilityMs: raw.stabilityMs };
}

function sample(p: Policy, value: unknown) {
  check(record(value) && record(value.host) && positive(value.observedAt)
    && record(value.uptime) && positive(value.uptime.observedAt) && value.uptime.observedAt <= value.observedAt,
    "observation");
  const host = value.host;
  check(digest(host.bootSha256) && host.volumeSha256 === p.volumeSha256, "host-or-volume");
  check(host.serverRestart === "unless-stopped" && host.webRestart === "unless-stopped"
    && host.loopbackOnly === true, "service-policy");
  check(host.databaseMode === "0600" && host.stateMode === "0700" && host.ownerMatches === true
    && host.stateWritable === true, "state-permissions");
  check(positive(host.webStartedAt) && positive(host.serverStartedAt)
    && Math.max(host.webStartedAt, host.serverStartedAt) <= value.uptime.observedAt, "service-start");
  const report = assess(p.change, value, p.action === "restart" ? "postflight" : "recovered", value.observedAt);
  check(report.recovery.action === "restore", "restore-drill-required");
  return { observed: value.observedAt, healthy: value.uptime.observedAt, boot: host.bootSha256,
    web: host.webStartedAt, server: host.serverStartedAt, archive: report.recovery.archiveSha256 };
}

export function review(p: Policy, evidence: unknown, stage: "preflight" | "verify", now = Date.now()) {
  check(record(evidence) && evidence.schema === "observations/1", "observations");
  const before = sample(p, evidence.before);
  if (stage === "preflight") {
    check(fresh(before.observed, now, 5 * minute) && fresh(before.healthy, now, 5 * minute), "baseline-age");
    return { ok: true, action: p.action, stage, event: "baseline-verified" };
  }
  check(stage === "verify" && positive(evidence.startedAt) && evidence.startedAt <= now
    && fresh(before.observed, evidence.startedAt, 5 * minute)
    && fresh(before.healthy, evidence.startedAt, 5 * minute), "baseline-age");

  // No reboot or image switch is inferred from a successful health request alone.
  const start = evidence.startedAt;
  let barrier = start;
  const replaced = { web: false, server: false };
  if (p.action === "rollback") {
    const incident = evidence.failure;
    check(record(incident) && record(incident.active) && positive(incident.observedAt)
      && incident.observedAt >= start && incident.observedAt <= now, "missing-incident");
    const fallBack = assess(p.change, incident, "rollback", incident.observedAt);
    check(fallBack.recovery.archiveSha256 === before.archive, "backup-changed");
    barrier = incident.observedAt;
    replaced.web = incident.active.web !== p.change.previous.web;
    replaced.server = incident.active.server !== p.change.previous.server;
    check(replaced.web || replaced.server, "no-rollout-observed");
  }
  check(evidence.first && evidence.stable, "missing-recovery");
  const first = sample(p, evidence.first);
  const stable = sample(p, evidence.stable);
  check(first.healthy >= barrier && stable.healthy > first.observed
    && fresh(stable.observed, now, 5 * minute) && fresh(stable.healthy, now, 5 * minute), "stale-recovery");
  check(first.archive === before.archive && stable.archive === before.archive, "backup-changed");
  if (p.action === "restart") {
    check(first.boot !== before.boot && first.web >= start && first.server >= start, "restart-unproven");
  } else {
    check(first.boot === before.boot && (!replaced.web || first.web >= barrier)
      && (!replaced.server || first.server >= barrier), "rollback-unproven");
  }
  check(first.boot === stable.boot && first.web === stable.web && first.server === stable.server, "service-restarted");
  const recoveryMs = first.healthy - start;
  const intervalMs = stable.healthy - first.healthy;
  check(recoveryMs <= p.recoveryLimitMs, "recovery-limit");
  check(intervalMs >= p.stabilityMs, "stability-window");
  return { ok: true, action: p.action, stage, event: "recovery-verified", recoveryMs, intervalMs };
}

if (import.meta.main) {
  const [stage, file, expected, observations, ...extra] = process.argv.slice(2);
  try {
    check((stage === "preflight" || stage === "verify") && file && expected && observations && !extra.length);
    const result = review(policy(pinned(file, expected)), readConfig(observations), stage);
    console.log(JSON.stringify({ ...result, policySha256: expected }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, event: "attention", reason: error instanceof Fault ? error.message : "input" }));
    process.exitCode = 1;
  }
}
