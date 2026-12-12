import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha } from "../uptime/http.ts";
import { policy, review } from "./review.ts";
import { rehearse, scenario } from "./rehearse.ts";

const now = 1_800_000_000_000;
test("offline drills exhibit a failure alert before restart and fallback recoveries", async () => {
  const result = await rehearse(now);
  assert.equal(result.simulated, true);
  assert.deepEqual(result.results.map(r => r.action), ["restart", "rollback"]);
  for (const action of result.results) assert.deepEqual(action.events, ["baseline-verified", "attention", "recovery-verified"]);
});

test("measure first success and stability against explicit operator limits", async () => {
  const { limits, evidence } = await scenario("restart", now);
  const observed = review(limits, evidence, "verify", now);
  assert.equal(observed.recoveryMs, 19_900);
  assert.equal(observed.intervalMs, 70_000);
  assert.throws(() => review({ ...limits, recoveryLimitMs: 19_899 }, evidence, "verify", now), /recovery-limit/);
  assert.throws(() => review({ ...limits, stabilityMs: 70_001 }, evidence, "verify", now), /stability-window/);
  assert.throws(() => policy({ ...limits, stabilityMs: 0 }), /policy/);
});

test("restart preflight confirms mounted state, owner, permissions, loopback and service policies", async () => {
  const { limits, evidence } = await scenario("restart", now);
  for (const changes of [{ volumeSha256: sha("different") }, { stateWritable: false }, { databaseMode: "0644" },
    { stateMode: "0755" }, { ownerMatches: false }, { webRestart: "no" }, { serverRestart: "always" },
    { loopbackOnly: false }]) {
    const before = { ...evidence.before, host: { ...evidence.before.host, ...changes } };
    assert.throws(() => review(limits, { ...evidence, before }, "preflight", now), /state|service|volume/);
  }
});

test("a real restore receipt is required and remains bound to the drill", async () => {
  const { limits, evidence } = await scenario("restart", now);
  evidence.before.verified.action = "verify";
  assert.throws(() => review(limits, evidence, "preflight", now), /restore-drill/);
  evidence.before.verified.action = "restore";
  evidence.first.verified.archiveSha256 = evidence.first.backup.archiveSha256 = sha("different");
  assert.throws(() => review(limits, evidence, "verify", now), /backup-changed/);
});

test("the old boot or a service still claiming an earlier start cannot demonstrate a restart", async () => {
  const { limits, evidence } = await scenario("restart", now);
  for (const change of [{ bootSha256: evidence.before.host.bootSha256 }, { webStartedAt: evidence.startedAt - 1 },
    { serverStartedAt: evidence.startedAt - 1 }]) {
    const first = { ...evidence.first, host: { ...evidence.first.host, ...change } };
    assert.throws(() => review(limits, { ...evidence, first }, "verify", now), /restart-unproven/);
  }
});

test("stale or replayed measurements cannot close the incident", async () => {
  const { limits, evidence } = await scenario("restart", now);
  const replay = { ...evidence, stable: evidence.first };
  assert.throws(() => review(limits, replay, "verify", now), /stale-recovery/);
  assert.throws(() => review(limits, evidence, "verify", now + 300_000), /stale-recovery/);
  assert.throws(() => review(limits, evidence, "preflight", now + 300_000), /baseline-age/);
  evidence.stable.host.webStartedAt++;
  assert.throws(() => review(limits, evidence, "verify", now), /service-restarted/);
});

test("rollback requires a changed or stopped known service and a running previous image pair", async () => {
  const { limits, evidence } = await scenario("rollback", now);
  const verify = (changes: object) => review(limits, { ...evidence, ...changes }, "verify", now);
  assert.throws(() => verify({ failure: null }), /missing-incident/);
  assert.throws(() => verify({ failure: { ...evidence.failure, active: evidence.before.active } }), /no-rollout-observed/);
  assert.throws(() => verify({ failure: { ...evidence.failure, active: { web: "untrusted", server: null } } }), /unknown-image/);
  evidence.first.active.web = limits.change.candidate.web;
  assert.throws(() => verify({}), /active-image/);
});

test("rollback cannot certify unrelated reboot, unavailable image, or mismatched served content", async () => {
  const { limits, evidence } = await scenario("rollback", now);
  const verify = (changes: object) => review(limits, { ...evidence, ...changes }, "verify", now);
  const host = { ...evidence.first.host, bootSha256: sha("another boot") };
  assert.throws(() => verify({ first: { ...evidence.first, host } }), /rollback-unproven/);
  assert.throws(() => verify({ failure: { ...evidence.failure, available: [] } }), /missing-image/);
  evidence.stable.uptime.checks.entry!.digest = sha("newer bytes");
  assert.throws(() => verify({}), /wrong-assets/);
});

test("command line verifies an independently pinned plan and emits local attention on failure", async t => {
  const { limits, evidence } = await scenario("restart", Date.now());
  const folder = mkdtempSync(join(tmpdir(), "ops-restart-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "policy.json");
  const report = join(folder, "observations.json");
  const bytes = JSON.stringify(limits);
  writeFileSync(file, bytes);
  writeFileSync(report, JSON.stringify(evidence));
  const cli = () => spawnSync(process.execPath, ["ops/recovery/review.ts", "verify", file, sha(bytes), report],
    { timeout: 5000, encoding: "utf8" });
  const ok = cli();
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).event, "recovery-verified");
  writeFileSync(file, bytes + "\n");
  const failed = cli();
  assert.equal(failed.status, 1);
  assert.deepEqual(JSON.parse(failed.stdout), { ok: false, event: "attention", reason: "plan-digest" });
});
