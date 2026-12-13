import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Fault, sha } from "../uptime/http.ts";
import { copyWeb, dependencies, inputs } from "./artifacts.ts";
import { localTransport, servedFiles, state } from "./observation.ts";
import { refused } from "./rehearsal.ts";
import { inventory, Sandbox } from "./sandbox.ts";

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "osq-check-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test("the rehearsal requires immutable inputs, a local dependency directory and two distinct artifacts", t => {
  const directory = scratch(t), modules = join(directory, "node_modules");
  mkdirSync(modules);
  const side = (key: string) => ({ directory, manifest: sha(key), commit: sha(key).slice(0, 40), apiVersion: "0.1.0" });
  const config = { schema: "local-rehearsal/1", modules, runtime: "sha256:" + sha("base"),
    previous: side("previous"), candidate: side("candidate") };
  assert.equal(inputs(config).modules, modules);
  for (const bad of [{ modules: directory }, { runtime: "runtime:latest" }, { candidate: config.previous },
    { candidate: { ...config.candidate, commit: "main" } }, { previous: { ...config.previous, manifest: "sum" } }]) {
    assert.throws(() => inputs({ ...config, ...bad }));
  }
  const alias = join(directory, "other");
  symlinkSync(directory, alias);
  assert.throws(() => inputs({ ...config, modules: join(alias, "node_modules") }), /drill-input/);
});

test("the server dependency closure excludes development, optional peers and unrelated workspaces", () => {
  const pkg = { version: "1", integrity: "sha512-abc", resolved: "https://registry.npmjs.org/fixture/-/fixture.tgz" };
  const pkgs = {
    "apps/server": { dependencies: { "@opensquadron/contracts": "*", express: "1" } },
    "node_modules/@opensquadron/contracts": { link: true, resolved: "packages/contracts" },
    "packages/contracts": { dependencies: { zod: "1" } },
    "node_modules/express": { ...pkg, dependencies: { nested: "1" }, peerDependencies: { missing: "1", peer: "1" },
      peerDependenciesMeta: { missing: { optional: true } } },
    "node_modules/express/node_modules/nested": pkg,
    "node_modules/peer": pkg, "node_modules/zod": pkg, "node_modules/react": pkg,
    "node_modules/unrelated": { resolved: "private" },
  };
  const { publicModules, workspaces } = dependencies(pkgs);
  assert.deepEqual(workspaces, new Set(["packages/contracts"]));
  assert.deepEqual(publicModules, new Set(["node_modules/zod", "node_modules/express",
    "node_modules/express/node_modules/nested", "node_modules/peer"]));
  for (const resolved of ["file:../../state", "https://registry.npmjs.org.other.invalid/p"]) {
    assert.throws(() => dependencies({ ...pkgs, "node_modules/zod": { ...pkg, resolved } }), /public-module/);
  }
  assert.throws(() => dependencies({ ...pkgs, "apps/server": { dependencies: { "../bad": "*" } } }), /module-name/);
  assert.throws(() => dependencies({ ...pkgs, "node_modules/@opensquadron/contracts":
    { link: true, resolved: "packages/../bad" } }), /workspace-path/);
});

test("every served file including a deferred chunk must match the approved inventory", t => {
  const root = scratch(t), www = join(root, "www");
  mkdirSync(join(www, "assets"), { recursive: true });
  const files = new Map([["index.html", "index"], ["boot.js", "boot"], ["_headers", "metadata"],
    ["assets/deferred.js", "show()"]]);
  const list = [...files].map(([name, data]) => {
    writeFileSync(join(www, name), data);
    return sha(data) + "  ./" + name + "\n";
  }).join("");
  const manifest = join(root, "SHA256SUMS");
  writeFileSync(manifest, list);
  function copy(content = list) {
    return copyWeb({ directory: root, manifest: sha(content) }, mkdtempSync(join(root, "copy-")));
  }
  const copied = copy();
  assert.equal(copied.size, 3);
  assert.equal(copied.get("assets/deferred.js"), sha("show()"));
  assert.throws(() => copy("unsigned"), /web-manifest/);
  writeFileSync(join(www, "assets/extra.js"), "replacement()");
  assert.throws(() => copy(), /web-shell/);
  unlinkSync(join(www, "assets/extra.js"));
  writeFileSync(join(www, "assets/deferred.js"), "other()");
  assert.throws(() => copy(), /web-digest/);
  unlinkSync(join(www, "assets/deferred.js"));
  symlinkSync(join(www, "boot.js"), join(www, "assets/deferred.js"));
  assert.throws(() => copy(), /drill-artifact/);
  const traversal = sha("secret") + "  ./../escape\n";
  writeFileSync(manifest, traversal);
  assert.throws(() => copy(traversal), /web-file/);
});

test("the fixture probe cannot change origins, pass credentials, reach non-health API routes or send data", async t => {
  const request = localTransport(scratch(t));
  const named = new URL("https://app.invalid/index.html");
  named.username = "fixture";
  for (const url of ["https://other.invalid/", named.href, "http://127.0.0.1/",
    "https://api.invalid/v1/devices", "https://app.invalid/?secret=x", "https://api.invalid/v1/health#token"]) {
    await assert.rejects(request(url, { method: "GET" }), /nonlocal-request/);
  }
  await assert.rejects(request("https://api.invalid/v1/health", { method: "POST" }), /nonlocal-request/);
  const files = new Map([["assets/chunk.js", sha("valid")]]);
  assert.equal(await servedFiles(async () => new Response("valid"), files), 1);
  await assert.rejects(servedFiles(async () => new Response("old"), files), /served-digest/);
  await assert.rejects(servedFiles(async () => new Response("valid", { status: 404 }), files), /served-digest/);
});

test("a rollback must retain changes made after the backup in the same private store", t => {
  const file = join(scratch(t), "state.sqlite");
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  chmodSync(file, 0o600);
  db.exec("PRAGMA user_version=1; CREATE TABLE rate_limits(key TEXT PRIMARY KEY, count INTEGER, expires_at INTEGER) STRICT");
  const first = state(file, 1, true);
  assert.throws(() => state(file, 2), /lost-record/);
  assert.equal(state(file, 2, true).inode, first.inode);
  db.exec("PRAGMA user_version=2");
  assert.throws(() => state(file, 2), /database-integrity/);
  chmodSync(file, 0o640);
  assert.throws(() => state(file, 2), /database-mode/);
});

test("cleanup refuses arbitrary paths, foreign identifiers, malformed entries and shell arguments", t => {
  const id = sha("container");
  assert.equal(inventory([{ kind: "container", id }, { kind: "image", id: "sha256:" + id }]).length, 2);
  for (const bad of [{ kind: "volume" }, { kind: "image", id }, { kind: "container", id: "--force" },
    { kind: "image", id: "app:latest" }]) assert.throws(() => inventory([bad]), /invalid-journal/);
  assert.throws(() => Sandbox.recover(scratch(t)), /invalid-session/);
  assert.throws(() => Sandbox.recover("/tmp/osq-rehearsal-" + "0".repeat(32) + "/.."), /invalid-session/);
});

test("the refusal verifier fails on accidental acceptance or an unrelated error", () => {
  assert.equal(refused("x", () => { throw new Fault("x"); }), "x");
  assert.throws(() => refused("x", () => true), /unsafe-acceptance/);
  assert.throws(() => refused("x", () => { throw new Fault("y"); }), /y/);
});
