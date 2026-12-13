import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { entryPoints, startupNames, targets, type Targets } from "../uptime/check.ts";
import { check, decode, Fault, json, readConfig, record, sha } from "../uptime/http.ts";

type Dict = Record<string, unknown>;
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const image = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
export const minute = 60_000;

export interface Build {
  commit: string;
  web: string;
  server: string;
  apiVersion: string;
  databaseSchema: number;
}
export interface Manifest extends Build {
  schema: "release/1";
  tree: string;
  assets: Record<string, string>;
}
export interface Plan {
  schema: "change/1";
  candidate: Manifest;
  previous: Manifest;
  targets: Targets;
  recipientSha256: string;
}
export type Stage = "preflight" | "postflight" | "rollback" | "recovered";
export function fresh(value: unknown, now: number, maxAge: number): value is number {
  return positive(value) && now >= value && now - value <= maxAge;
}

function buildSpec(value: unknown): Build {
  check(record(value) && revision(value.commit) && image(value.web) && image(value.server)
    && value.web !== value.server && typeof value.apiVersion === "string"
    && /^[\w.+-]{1,64}$/.test(value.apiVersion) && value.databaseSchema === 1, "build");
  return { commit: value.commit, web: value.web, server: value.server,
    apiVersion: value.apiVersion, databaseSchema: value.databaseSchema };
}

function manifest(value: unknown): Manifest {
  const build = buildSpec(value);
  check(record(value) && value.schema === "release/1" && revision(value.tree) && record(value.assets), "manifest");
  const assets = value.assets;
  const keys = Object.keys(assets);
  const names = ["client", ...startupNames(keys.filter(k => k.startsWith("style")).length,
    keys.filter(k => k.startsWith("preload")).length)];
  check(keys.length === names.length && names.every(key => digest(assets[key])), "asset-digests");
  return { ...build, schema: value.schema, tree: value.tree, assets: assets as Manifest["assets"] };
}

export function plan(value: unknown): Plan {
  check(record(value) && value.schema === "change/1"
    && digest(value.recipientSha256), "plan");
  const candidate = manifest(value.candidate);
  const previous = manifest(value.previous);
  check(candidate.commit !== previous.commit && (candidate.web !== previous.web || candidate.server !== previous.server)
    && candidate.web !== previous.server && candidate.server !== previous.web, "indistinguishable-releases");
  if (candidate.web === previous.web) {
    check(Object.keys(candidate.assets).length === Object.keys(previous.assets).length
      && Object.keys(candidate.assets).every(k => candidate.assets[k] === previous.assets[k]), "image-content-conflict");
  }
  if (candidate.server === previous.server) check(candidate.apiVersion === previous.apiVersion, "image-content-conflict");
  const expected = targets(value.targets);
  check(!expected.apiVersion || (candidate.apiVersion === expected.apiVersion
    && previous.apiVersion === expected.apiVersion), "incompatible-version-pin");
  return { schema: value.schema, candidate, previous, targets: expected, recipientSha256: value.recipientSha256 };
}

function bounded(file: string, limit: number) {
  const info = lstatSync(file);
  check(info.isFile() && info.size > 0 && info.size <= limit && realpathSync(file) === resolve(file), "artifact-file");
  const data = readFileSync(file);
  check(data.length === info.size, "artifact-changed");
  return data;
}
export function pinned(file: string, expected: string): unknown {
  const data = bounded(file, 64 * 1024);
  check(digest(expected) && sha(data) === expected, "plan-digest");
  return json(data);
}

type Git = (...args: string[]) => string;
function git(...args: string[]) {
  try {
    return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd: resolve(import.meta.dirname, "../.."),
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, maxBuffer: 128 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch { throw new Fault("source-unavailable"); }
}

export function source(commit: string, run: Git = git): string {
  if (run === git) check(run("rev-parse", "--show-toplevel") === realpathSync(resolve(import.meta.dirname, "../..")),
    "wrong-checkout");
  check(revision(commit) && run("rev-parse", "--verify", "HEAD") === commit, "source-revision");
  check(!run("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"), "source-dirty");
  const tree = run("rev-parse", "--verify", commit + "^{tree}");
  check(revision(tree), "source-tree");
  return tree;
}

export function recordBuild(config: unknown, directory: string, run: Git = git): Manifest {
  const build = buildSpec(config);
  const tree = source(build.commit, run);
  const html = bounded(join(directory, "index.html"), 512 * 1024);
  const assets: Record<string, string> = { client: sha(html) };
  for (const [name, path] of Object.entries(entryPoints(decode(html)))) {
    const bytes = bounded(join(directory, path), name === "boot" || name.startsWith("style") ? 1024 ** 2 : 8 * 1024 ** 2);
    const text = decode(bytes);
    check(!/^\s*</.test(text) && /\S/.test(text)
      && (name !== "boot" || text.includes("opensquadron.settings.v1")), "invalid-asset");
    assets[name] = sha(bytes);
  }
  return { schema: "release/1", ...build, tree, assets };
}

export function recoveryEvidence(backup: unknown, verified: unknown, recipient: string, now: number, observedAt = now) {
  check(record(backup) && record(verified) && backup.schema === "sqlite/1" && verified.schema === "sqlite/1"
    && backup.ok === true && verified.ok === true && backup.action === "backup"
    && (verified.action === "verify" || verified.action === "restore"), "backup-proof");
  check(fresh(backup.completedAt, now, 24 * 60 * minute) && fresh(verified.completedAt, now, 24 * 60 * minute)
    && backup.completedAt <= verified.completedAt && verified.completedAt <= observedAt, "backup-age");
  check(backup.sqliteSchema === 1 && backup.recipientSha256 === recipient && digest(backup.archiveSha256)
    && digest(backup.databaseSha256) && positive(backup.databaseBytes) && positive(backup.archiveBytes)
    && ["sqliteSchema", "recipientSha256", "archiveSha256", "databaseSha256", "databaseBytes", "archiveBytes"]
      .every(key => backup[key] === verified[key]), "restore-mismatch");
  return { action: verified.action, archiveSha256: backup.archiveSha256 };
}

export function serving(health: unknown, expected: Manifest, origins: Targets, now: number, since: number, observedAt = now) {
  check(record(health) && health.schema === "uptime/1" && health.profile === sha(JSON.stringify(origins)) && health.ok === true
    && record(health.checks), "uptime");
  check(fresh(health.observedAt, now, 5 * minute) && health.observedAt >= since && health.observedAt <= observedAt, "uptime-age");
  const checks = health.checks;
  const extra = [origins.landing && "landing", origins.api && "api"].filter(Boolean) as string[];
  const entries = Object.keys(expected.assets);
  for (const name of new Set(["web", "proxy", ...entries, ...extra, ...Object.keys(checks)])) {
    const finding = checks[name];
    check(record(finding) && finding.ok === true && finding.code === "ok", "incomplete-uptime");
    if (name === "proxy" || name === "api") {
      check(finding.apiVersionHash === sha(expected.apiVersion), "wrong-api");
    }
    if (name.startsWith("style") || name.startsWith("preload")) check(entries.includes(name), "wrong-assets");
  }
  for (const name of entries) {
    const finding = checks[name] as Dict;
    check(finding.digest === expected.assets[name], "wrong-assets");
  }
}

export function assess(change: Plan, facts: unknown, stage: Stage, now = Date.now(), run: Git = git) {
  check(["preflight", "postflight", "rollback", "recovered"].includes(stage), "stage");
  check(record(facts) && facts.schema === "inventory/1" && record(facts.active)
    && Array.isArray(facts.available) && facts.available.every(image), "inventory");
  check(fresh(facts.observedAt, now, 5 * minute) && fresh(facts.since, now, 30 * minute)
    && facts.since <= facts.observedAt, "inventory-age");
  const { candidate, previous } = change;
  if (stage === "preflight") {
    check(source(candidate.commit, run) === candidate.tree, "candidate-tree");
    check(run("rev-parse", "--verify", previous.commit + "^{tree}") === previous.tree, "previous-tree");
  }
  const reverting = stage === "rollback";
  const expected = stage === "postflight" ? candidate : previous;
  const required = stage === "preflight" || stage === "postflight" ? [candidate, previous] : [previous];
  const available = new Set(facts.available);
  for (const item of required) {
    check(available.has(item.web) && available.has(item.server), "missing-image");
  }
  check(facts.databaseSchema === expected.databaseSchema, "schema-incompatible");
  const recovery = recoveryEvidence(facts.backup, facts.verified, change.recipientSha256, now, facts.observedAt);
  for (const service of ["web", "server"] as const) {
    const current = facts.active[service];
    // Partial rollout may leave one known service stopped or on the other known image.
    if (reverting) check(current === null || current === candidate[service] || current === previous[service], "unknown-image");
    else check(current === expected[service], "active-image");
  }
  if (!reverting) serving(facts.uptime, expected, change.targets, now, facts.since, facts.observedAt);
  const selected = stage === "preflight" ? candidate : expected;
  return { schema: "assessment/1", stage, ok: true, assessedAt: now, commit: selected.commit,
    web: selected.web, server: selected.server, availabilityChecked: !reverting, recovery };
}

if (import.meta.main) {
  const [action, first, second, third, fourth, ...extra] = process.argv.slice(2);
  try {
    check(first && second && !extra.length);
    if (action === "record" && third === undefined && fourth === undefined) {
      console.log(JSON.stringify(recordBuild(readConfig(first), second)));
    } else {
      check(action === "assess" && third && fourth);
      const result = assess(plan(pinned(first, second)), readConfig(third), fourth as Stage);
      console.log(JSON.stringify({ ...result, planSha256: second }));
    }
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Fault ? error.message : "invalid-input" }));
    process.exitCode = 1;
  }
}
