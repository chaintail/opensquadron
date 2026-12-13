import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { rehearsal } from "../../../ops/deployment/fixtures.ts";
import { sha } from "../../../ops/uptime/http.ts";

const root = resolve(import.meta.dirname, "../../..");
const stub = readFileSync(join(import.meta.dirname, "tests/release-command.sh"));
type Service = "web" | "server";
type Options = {
  check?: boolean;
  rollback?: boolean;
  fault?: string;
  volume?: "migrated" | "unmarked" | "copy";
  extra?: string[];
};

// Run the actual deploy and health scripts with a private PATH. No fallback to
// the developer's CLI tools, Docker daemon, network, settings or saved files.
async function run(service: Service, options: Options = {}) {
  const { check, rollback, fault = "", volume = "absent", extra = [] } = options;
  const dir = mkdtempSync(join(tmpdir(), "osq-release-test-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const tool of ["bash", "awk", "cat", "cut", "date", "dirname", "grep", "head", "sed", "sha256sum", "sleep", "stat", "touch", "tr"]) {
      symlinkSync(join("/usr/bin", tool), join(bin, tool));
    }
    symlinkSync(process.execPath, join(bin, "node"));
    const tools = ["git", "df", "curl", "docker"];
    for (const name of tools) {
      const path = join(bin, name);
      writeFileSync(path, stub, { mode: 0o700 });
      assert.deepEqual(readFileSync(path), stub);
    }

    const { change, before, after } = await rehearsal(Date.now() - (fault === "stale" ? 360_000 : 0));
    const { candidate, previous } = change;
    const selection = rollback ? previous : candidate;
    const inventory = rollback ? after : before;
    if (fault === "unknown") inventory.active[service] = "sha256:" + sha("other");
    const inactive = ["absent", "stopped", "alien-stopped", "inaccessible"].includes(fault);
    if (inactive) Object.assign(inventory.active, { [service]: null });
    if (fault === "schema") inventory.databaseSchema = 2;
    if (fault === "tag") selection[service] = "opensquadron-" + service + ":local";
    if (fault === "short") selection[service] = selection[service].slice(0, 20);
    if (fault === "wrong-service") selection[service] = selection[service === "web" ? "server" : "web"];
    const file = join(dir, "change.json");
    const facts = join(dir, "inventory.json");
    const bytes = JSON.stringify(change);
    const pin = sha(bytes);
    writeFileSync(file, bytes + (fault === "mutated" ? "\n" : ""));
    writeFileSync(facts, JSON.stringify(inventory));
    const envFile = join(dir, "test.env");
    const canary = "synthetic-private-value";
    writeFileSync(envFile, "SIWS_ORIGIN=https://site.invalid\nTEST_PRIVATE=" + canary + "\n", { mode: fault === "env" ? 0o644 : 0o600 });
    const log = join(dir, "web.log");
    const stage = rollback ? "rollback" : "preflight";
    const release = ["--release", file, pin, facts, fault === "stage" ? "postflight" : stage];
    const args = [check ? "--check" : "--apply", "--wait", "1", ...extra];
    if (fault === "truncated") args.push(service === "web" ? "--log-file" : "--host", "--release");
    else if (fault !== "checkout") args.push(...release);
    if (fault === "double") args.push(...release);
    const env = {
      PATH: bin, HOME: dir, TMPDIR: dir, LC_ALL: "C", ROOT: root, SERVICE: service, VOLUME: volume,
      ACTIVE: inventory.active[service] ?? "-", SELECTED: selection[service], FALLBACK: previous[service],
      OTHER: "sha256:" + sha("different"), OLD_ID: sha("old"), NEW_ID: sha("new"),
      CANDIDATE: candidate.commit, PREVIOUS: previous.commit, TREE: candidate.tree, OLD_TREE: previous.tree,
      OPENSQUADRON_ENV_FILE: envFile, OPENSQUADRON_WEB_DEPLOY_LOG: log, FAULT: fault, CANARY: canary,
    };
    const resolved = spawnSync(join(bin, "bash"), ["-c", 'type -P "$@"', "_", ...tools], { env, cwd: dir, encoding: "utf8" });
    assert.equal(resolved.status, 0);
    assert.deepEqual(resolved.stdout.trim().split("\n"), tools.map(name => join(bin, name)));
    const result = spawnSync(join(root, "apps", service, "ops/deploy.sh"), args, {
      env, cwd: dir, timeout: 15_000, encoding: "utf8",
    });
    assert.equal(result.signal, null, fault);
    assert.ok(!result.error);
    const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
    const events = read(join(dir, "events")).trim().split("\n").filter(Boolean);
    const out = result.stdout + result.stderr + read(log);
    assert.ok(!out.includes(canary), "deployment output contained private test data");
    assert.ok(!events.some(line => line.startsWith("unexpected ")), events.join(", "));
    if (check) {
      assert.ok(!events.some(line => /^(write|create|start|stop|probe|build|up)\b/.test(line)));
      assert.ok(!existsSync(log));
    }
    return { status: result.status, out, events, selected: selection[service], commit: selection.commit };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const service of ["web", "server"] as const) {
  test(`${service} keeps the ordinary checkout build and health checks`, async () => {
    const { status, events, out } = await run(service, { fault: "checkout" });
    assert.equal(status, 0, out);
    assert.deepEqual(events.slice(0, 2), ["build", "up"]);
    assert.ok(events.includes("probe"));
  });

  for (const rollback of [false, true]) {
    const direction = rollback ? "rollback" : "preflight";
    test(`${service} ${direction} check selects the exact local image without a write`, async () => {
      const { status, events, out, selected, commit } = await run(service, { rollback, check: true });
      assert.equal(status, 0, out);
      assert.ok(out.includes(selected) && out.includes(commit));
      assert.match(out, /--no-build --pull never --no-start/);
      assert.doesNotMatch(out, /:local|compose .* build\b| up -d/);
      assert.ok(events.includes("image " + selected) && events.includes("config"));
    });

    test(`${service} ${direction} proves stopped and running identity before and after health`, async () => {
      const { status, events, out, selected, commit } = await run(service, { rollback });
      assert.equal(status, 0, out);
      assert.ok(out.includes(selected) && out.includes(commit));
      assert.ok(!events.includes("build") && !events.includes("up"));
      const creation = events.indexOf("create " + selected);
      assert.ok(creation > 0);
      assert.deepEqual(events.slice(creation + 1).filter(event => !event.startsWith("image ")).slice(0, 3), [
        "inspect created " + selected, "start", "inspect running " + selected,
      ]);
      assert.ok(events.includes("probe"));
      assert.equal(events.at(-1), "inspect running " + selected);
      if (service === "web") assert.match(out, /checks=7\/7/);
      else assert.match(out, /STATE-MIGRATION skipped files=0 bytes=0/);
    });
  }

  test(`${service} refuses untrusted or stale inputs before a switch`, async () => {
    for (const fault of ["dirty", "stage", "truncated", "double", "mutated", "stale", "schema", "unknown", "tag", "short", "wrong-service"]) {
      const { status, events } = await run(service, { fault });
      assert.notEqual(status, 0, fault);
      assert.deepEqual(events, [], fault);
    }
    const mixed = await run(service, { extra: ["--check"] });
    assert.equal(mixed.status, 2);
    assert.deepEqual(mixed.events, []);
    if (service === "web") {
      assert.equal((await run(service, { extra: ["--pull", "--no-pull"] })).status, 2);
    }
  });

  test(`${service} refuses mismatched or unavailable local images and current state`, async () => {
    for (const fault of ["missing", "fallback", "wrong-image", "foreign", "compose", "inaccessible", "swapped", "changed", "alien-stopped"]) {
      const { status, events } = await run(service, { fault, rollback: fault === "inaccessible" || fault === "alien-stopped" });
      assert.notEqual(status, 0, fault);
      assert.ok(!events.some(line => /^(write|create|start|stop|probe|build|up)\b/.test(line)), fault);
    }
    assert.notEqual((await run(service, { check: true, fault: "wrong-image" })).status, 0);
    const lost = await run(service, { fault: "lost-fallback" });
    assert.notEqual(lost.status, 0);
    assert.ok(lost.events.includes("start") && !lost.events.includes("probe"));
  });

  test(`${service} never starts a mismatched container or certifies a failed or displaced one`, async () => {
    for (const fault of ["create", "staged", "running", "drift", "health"]) {
      const { status, events } = await run(service, { fault, rollback: true });
      assert.notEqual(status, 0, fault);
      assert.equal(events.includes("start"), !["create", "staged"].includes(fault), fault);
      assert.equal(events.includes("probe"), ["drift", "health"].includes(fault), fault);
      assert.equal(events.includes("diagnostics"), service === "server" && fault === "health", fault);
      assert.equal(events.filter(line => line.startsWith("create ")).length, 1, fault);
    }
  });

  test(`${service} rollback can recover an absent or known stopped service`, async () => {
    for (const fault of ["absent", "stopped"]) {
      const { status, out } = await run(service, { fault, rollback: true });
      assert.equal(status, 0, out);
    }
  });
}

test("server reads the selected image's uid, preserves complete volumes and refuses unmarked state", async () => {
  for (const check of [true, false]) {
    const { status, out, events, selected } = await run("server", { check, volume: "migrated", rollback: true });
    assert.equal(status, 0, out);
    assert.ok(events.includes("uid " + selected) && events.includes("read " + selected));
    assert.ok(!events.some(line => line.startsWith("write ")));
    assert.match(out, /STATE-MIGRATION skipped files=2 bytes=20/);
  }
  const refused = await run("server", { volume: "unmarked" });
  assert.notEqual(refused.status, 0);
  assert.match(refused.out, /STATE-MIGRATION refused/);
  assert.ok(!refused.events.some(line => /^(write|stop|start|create)\b/.test(line)));
});

test("server blocks a lost volume, a changed input or an exposed configuration before migration", async () => {
  for (const check of [true, false]) {
    for (const fault of ["lost-volume", "env"]) {
      const { status, events } = await run("server", { check, fault, rollback: true });
      assert.notEqual(status, 0, fault);
      assert.ok(!events.some(line => /^(write|create|stop|start)\b/.test(line)));
    }
  }
  for (const fault of ["changed", "swapped"]) {
    const { status, events } = await run("server", { fault, volume: "copy" });
    assert.notEqual(status, 0, fault);
    assert.ok(!events.some(line => /^(write|create|stop|start)\b/.test(line)));
  }
});

test("server checks ownership with the selected rollback uid and verifies any repair", async () => {
  const options = { rollback: true, fault: "repair", volume: "migrated" } as const;
  const preview = await run("server", { ...options, check: true });
  assert.equal(preview.status, 0, preview.out);
  assert.match(preview.out, /STATE-MIGRATION needs_ownership_repair/);
  const repaired = await run("server", options);
  assert.equal(repaired.status, 0, repaired.out);
  assert.match(repaired.out, /STATE-MIGRATION ownership_repaired files=2 bytes=20/);
  assert.equal(repaired.events.filter(line => line === "write " + repaired.selected).length, 2);
});

test("all server copy helpers run the selected image without pulling or networking", async () => {
  const { status, events, out, selected } = await run("server", { volume: "copy", fault: "legacy" });
  assert.equal(status, 0, out);
  assert.match(out, /STATE-MIGRATION copied files=2 bytes=20/);
  assert.ok(events.includes("stop") && events.indexOf("stop") < events.indexOf("remove"));
  assert.ok(events.indexOf("remove") < events.indexOf("write " + selected));
  assert.ok(events.includes("uid " + selected) && events.includes("read " + selected));
  assert.equal(events.filter(line => line === "write " + selected).length, 4);
  assert.ok(events.indexOf("create " + selected) > events.lastIndexOf("write " + selected));
  const replaced = await run("server", { volume: "copy", fault: "legacy-swapped" });
  assert.notEqual(replaced.status, 0);
  assert.ok(replaced.events.includes("stop"));
  assert.ok(!replaced.events.some(line => /^(remove|write|create|start)\b/.test(line)));
});
