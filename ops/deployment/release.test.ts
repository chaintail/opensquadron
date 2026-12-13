import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { sha } from "../uptime/http.ts";
import { assess, minute, plan, recordBuild, source } from "./release.ts";
import { dist, rehearsal, release, rev, sourceFor } from "./fixtures.ts";

const now = 1_800_000_000_000;

test("candidate preflight, matching postflight, rollback selection and recovered service are distinct", async () => {
  const { change, before, after, run } = await rehearsal(now);
  assert.equal(assess(change, before, "preflight", now, run).commit, change.candidate.commit);
  assert.equal(assess(change, after, "postflight", now).web, change.candidate.web);
  const interrupted = { ...after, active: { server: change.previous.server, web: null }, uptime: { ok: false } };
  assert.throws(() => assess(change, interrupted, "postflight", now), /active-image/);
  const rollback = assess(change, interrupted, "rollback", now);
  assert.equal(rollback.web, change.previous.web);
  assert.equal(rollback.server, change.previous.server);
  assert.equal(rollback.availabilityChecked, false);
  assert.equal(assess(change, before, "recovered", now).availabilityChecked, true);
});

test("recording compares the full source revision, tree and exact local file content", () => {
  const { build, files } = release("new", "1.0.0");
  const dir = dist(files);
  try {
    const recorded = recordBuild(build, dir, sourceFor(build));
    assert.equal(recorded.tree, rev(build.commit + "^{tree}"));
    assert.equal(recorded.assets.style, sha(files["/assets/index-new.css"]!));
    writeFileSync(join(dir, "assets/index-new.js"), "changed()");
    assert.notEqual(recordBuild(build, dir, sourceFor(build)).assets.entry, recorded.assets.entry);
    unlinkSync(join(dir, "boot.js"));
    symlinkSync(join(dir, "index.html"), join(dir, "boot.js"));
    assert.throws(() => recordBuild(build, dir, sourceFor(build)), /artifact-file/);
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("every secondary stylesheet and module preload must be present, pinned and served unchanged", async t => {
  const { change, after } = await rehearsal(now);
  const { build, files } = release("candidate", change.candidate.apiVersion);
  files["/index.html"] += '<link rel="modulepreload" href="/assets/vendor.js"><link rel="stylesheet" href="/assets/tokens.css">';
  files["/assets/vendor.js"] = "module()";
  files["/assets/tokens.css"] = ":root{color:green}";
  const dir = dist(files);
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const record = () => recordBuild(build, dir, sourceFor(build));
  const candidate = record();
  const pinned = plan({ ...change, candidate });
  const post = () => assess(pinned, after, "postflight", now);
  for (const [name, digest] of Object.entries(candidate.assets)) {
    after.uptime.checks[name] = { ...after.uptime.checks.entry!, digest };
  }
  assert.equal(post().ok, true);
  for (const [name, file] of [["style2", "assets/tokens.css"], ["preload1", "assets/vendor.js"]] as const) {
    const finding = after.uptime.checks[name]!;
    assert.equal(finding.digest, sha(files["/" + file]!));
    delete after.uptime.checks[name];
    assert.throws(post, /incomplete-uptime/);
    after.uptime.checks[name] = { ...finding, digest: sha("wrong") };
    assert.throws(post, /wrong-assets/);
    after.uptime.checks[name] = finding;
    unlinkSync(join(dir, file));
    assert.throws(record, /ENOENT/);
    writeFileSync(join(dir, file), files["/" + file]!);
  }
  after.uptime.checks.preload2 = after.uptime.checks.preload1!;
  assert.throws(post, /wrong-assets/);
});

test("a manifest cannot skip a numbered entry or reuse an image with a different startup set", async () => {
  const { change } = await rehearsal(now);
  for (const invalid of ["style3", "preload0", "preload2", "unknown"]) {
    const candidate = { ...change.candidate, assets: { ...change.candidate.assets, [invalid]: sha("extra") } };
    assert.throws(() => plan({ ...change, candidate }), /asset-digests/);
  }
  const previous = { ...change.previous, web: change.candidate.web, assets: { ...change.candidate.assets, style2: sha("extra") } };
  assert.throws(() => plan({ ...change, previous }), /image-content-conflict/);
});

test("abbreviated or dirty sources and divergent earlier trees block preflight", async () => {
  const { change, before, run } = await rehearsal(now);
  assert.throws(() => source(change.candidate.commit.slice(0, 8), run), /source-revision/);
  assert.throws(() => source(change.previous.commit, run), /source-revision/);
  assert.throws(() => source(change.candidate.commit, (...args) => args[0] === "status" ? " M tracked" : run(...args)), /source-dirty/);
  change.previous.tree = rev("wrong");
  assert.throws(() => assess(change, before, "preflight", now, run), /previous-tree/);
  change.candidate.tree = rev("different");
  assert.throws(() => assess(change, before, "preflight", now, run), /candidate-tree/);
});

test("mutable tags, inconsistent immutable image claims and unsupported schema changes are rejected", async () => {
  const { change } = await rehearsal(now);
  const withBuild = (fields: object) => plan({ ...change, candidate: { ...change.candidate, ...fields } });
  assert.throws(() => withBuild({ web: "web:local" }), /build/);
  assert.throws(() => withBuild({ databaseSchema: 2 }), /build/);
  assert.throws(() => withBuild({ web: change.previous.web }), /image-content-conflict/);
  assert.throws(() => withBuild({ server: change.previous.server }), /image-content-conflict/);
  assert.throws(() => withBuild({ commit: change.previous.commit }), /indistinguishable/);
  assert.throws(() => plan({ ...change, targets: { ...change.targets, apiVersion: "0.1.0" } }), /version-pin/);
});

test("unavailable images, foreign services or a newer database prevent rollback", async () => {
  const { change, after } = await rehearsal(now);
  const rollback = (fields: object) => assess(change, { ...after, ...fields }, "rollback", now);
  assert.throws(() => rollback({ available: after.available.slice(0, 3) }), /missing-image/);
  assert.throws(() => rollback({ databaseSchema: 2 }), /schema-incompatible/);
  assert.throws(() => rollback({ active: { ...after.active, server: "sha256:" + sha("foreign") } }), /unknown-image/);
  assert.equal(rollback({ available: after.available.slice(2) }).ok, true);
});

test("stale, future and pre-change observations cannot certify a rollout", async () => {
  const { change, after } = await rehearsal(now);
  const post = (fields: object) => assess(change, { ...after, ...fields }, "postflight", now);
  for (const t of [now - 6 * minute, now + 1]) assert.throws(() => post({ observedAt: t }), /inventory-age/);
  assert.throws(() => post({ since: now - 31 * minute }), /inventory-age/);
  for (const t of [now - 1001, now + 1]) {
    assert.throws(() => post({ uptime: { ...after.uptime, observedAt: t } }), /uptime-age/);
  }
});

test("a later health read or restore cannot retroactively certify an earlier inventory", async () => {
  const { change, after } = await rehearsal(now);
  const later = after.observedAt + 1;
  assert.throws(() => assess(change, { ...after, uptime: { ...after.uptime, observedAt: later } },
    "postflight", now), /uptime-age/);
  assert.throws(() => assess(change, { ...after, verified: { ...after.verified, completedAt: later } },
    "rollback", now), /backup-age/);
});

test("recovery evidence is fresh and bound to the same backup, recipient, schema and bytes", async () => {
  const { change, after } = await rehearsal(now);
  const post = (fields: object) => assess(change, { ...after, ...fields }, "postflight", now);
  for (const key of ["recipientSha256", "archiveSha256", "databaseSha256", "databaseBytes", "archiveBytes", "sqliteSchema"]) {
    assert.throws(() => post({ verified: { ...after.verified, [key]: "mismatch" } }), /restore-mismatch/);
  }
  assert.throws(() => post({ verified: after.backup }), /backup-proof/);
  assert.throws(() => post({ backup: { ...after.backup, completedAt: now - 1441 * minute } }), /backup-age/);
  assert.throws(() => post({ verified: { ...after.verified, completedAt: now - 20_000 } }), /backup-age/);
  assert.equal(post({ verified: { ...after.verified, action: "verify" } }).recovery.action, "verify");
});

test("health is required for the configured profile, including direct API and landing page", async () => {
  const { change, after } = await rehearsal(now);
  const post = () => assess(change, after, "postflight", now);
  for (const name of ["api", "proxy", "web", "client", "entry", "boot", "style", "landing"]) {
    const check = after.uptime.checks[name]!;
    delete after.uptime.checks[name];
    assert.throws(post, /incomplete-uptime/);
    after.uptime.checks[name] = check;
  }
  after.uptime.profile = sha("elsewhere");
  assert.throws(post, /uptime/);
});

test("healthy codes do not mask the previous bundle, old API or a challenged route", async () => {
  const { change, before, after } = await rehearsal(now);
  const post = () => assess(change, after, "postflight", now);
  const clean = { ...after.uptime.checks };
  after.uptime.checks.entry = before.uptime.checks.entry!;
  assert.throws(post, /wrong-assets/);
  after.uptime.checks.entry = clean.entry!;
  after.uptime.checks.proxy = before.uptime.checks.proxy!;
  assert.throws(post, /wrong-api/);
  after.uptime.checks.proxy = clean.proxy!;
  after.uptime.checks.api!.code = "access-challenge";
  assert.throws(post, /incomplete-uptime/);
});

test("CLI requires a plan digest pinned outside the observations and never prints raw input", async t => {
  const { change, after } = await rehearsal();
  const dir = mkdtempSync(join(tmpdir(), "osq-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const approval = join(dir, "plan.json"), facts = join(dir, "facts.json");
  const data = JSON.stringify(change);
  writeFileSync(approval, data);
  writeFileSync(facts, JSON.stringify({ ...after, internal: "private-fixture" }));
  function run() {
    const cli = spawnSync(process.execPath, ["ops/deployment/release.ts", "assess", approval, sha(data), facts, "postflight"],
      { encoding: "utf8", timeout: 10_000 });
    assert.equal(cli.stderr, "");
    assert.ok(!cli.stdout.includes("private-fixture"));
    return JSON.parse(cli.stdout);
  }
  assert.equal(run().planSha256, sha(data));
  writeFileSync(approval, data + "\n");
  assert.equal(run().error, "plan-digest");
});
