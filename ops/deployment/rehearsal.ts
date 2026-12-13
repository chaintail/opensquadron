/** An explicitly invoked, local-only application rollback. No deploy, compose or remote calls. */
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { observe } from "../uptime/check.ts";
import { check, Fault, sha } from "../uptime/http.ts";
import { assess, pinned, plan, recordBuild, type Manifest, type Stage } from "./release.ts";
import { inputs, prepare } from "./artifacts.ts";
import { database, localTransport, origins, saveAndRestore, servedFiles, state } from "./observation.ts";
import { Sandbox } from "./sandbox.ts";

async function start(lab: Sandbox, image: string, role: "web" | "server") {
  const path = join(lab.root, "sockets", role + ".sock");
  check(!existsSync(path), "previous-socket");
  const id = lab.start(image, role);
  for (let n = 0; n < 150 && !existsSync(path); n++) {
    await pause(100);
    if (n % 10 === 9) check(lab.active(id), role + "-exited");
  }
  check(existsSync(path) && lstatSync(path).isSocket() && lab.active(id) === image, role + "-startup");
  return id;
}

export function refused(code: string, action: () => unknown) {
  try {
    action();
  } catch (error) {
    if (error instanceof Fault && error.message === code) return code;
    throw error;
  }
  throw new Fault("unsafe-acceptance");
}

async function drill(lab: Sandbox, config: ReturnType<typeof inputs>, inputSha256: string) {
  const runtime = lab.runtime(config.runtime);
  const artifacts = prepare(lab.root, config);
  const libraries = lab.layer(runtime, artifacts.deps);
  function pair(source: typeof artifacts.previous) {
    const { commit, apiVersion } = source.input;
    const web = lab.layer(runtime, source.web), server = lab.layer(libraries, source.server);
    return recordBuild({ commit, apiVersion, web, server, databaseSchema: 1 }, source.www, source.run);
  }
  const previous = pair(artifacts.previous), candidate = pair(artifacts.candidate);
  const transport = localTransport(lab.root), db = database(lab.root);
  let since = Date.now();
  let server = await start(lab, previous.server, "server");
  let web = await start(lab, previous.web, "web");
  const first = state(db, 1, true);
  const { recipientSha256, backup, verified } = saveAndRestore(lab.root);
  const change = plan({ schema: "change/1", previous, candidate, targets: origins, recipientSha256 });
  const planSha256 = sha(JSON.stringify(change));
  const stages: unknown[] = [];

  async function capture(count: 1 | 2) {
    const active = { web: lab.active(web), server: lab.active(server) };
    const available = lab.available();
    const uptime = await observe(origins, transport);
    const observed = state(db, count);
    check(observed.inode === first.inode, "database-replaced");
    check(lab.active(web) === active.web && lab.active(server) === active.server, "pair-changed");
    return { schema: "inventory/1", since, observedAt: Date.now(), active, available,
      databaseSchema: observed.schema, backup, verified, uptime };
  }
  async function confirm(stage: Stage, files: Map<string, string>, count: 1 | 2, expected: Manifest) {
    const served = await servedFiles(transport, files);
    const facts = await capture(count);
    const result = assess(change, facts, stage, Date.now(), artifacts.candidate.run);
    check(facts.active.web === expected.web && facts.active.server === expected.server, "pair");
    check(result.availabilityChecked && facts.uptime.checks.proxy?.apiVersionHash === sha(expected.apiVersion)
      && facts.uptime.checks.api?.apiVersionHash === sha(expected.apiVersion), "health");
    stages.push({ stage, active: facts.active, apiVersion: expected.apiVersion, served, records: count,
      observedAt: facts.observedAt, uptime: facts.uptime, selected: result.commit });
    return facts;
  }

  await confirm("preflight", artifacts.previous.files, 1, previous);
  // Deliberately expose a mixed pair inside the sandbox. Both health endpoints may still be green.
  since = Date.now();
  lab.stop(web);
  web = await start(lab, candidate.web, "web");
  const mixed = await capture(1);
  check(mixed.uptime.ok && mixed.active.server === previous.server && mixed.active.web === candidate.web, "mixed-control");
  const partial = refused("active-image", () => assess(change, mixed, "postflight"));
  since = Date.now();
  lab.stop(server);
  server = await start(lab, candidate.server, "server");
  check(state(db, 1).inode === first.inode, "database-replaced");
  state(db, 2, true);
  const live = await confirm("postflight", artifacts.candidate.files, 2, candidate);

  // Mutate copies of the observed inventory. Never damage or migrate the actual store to test a refusal.
  const injected = [
    refused("schema-incompatible", () => assess(change, { ...live, databaseSchema: 2 }, "rollback")),
    refused("unknown-image", () => assess(change, { ...live, active: { ...live.active, server: runtime } }, "rollback")),
    refused("missing-image", () => assess(change,
      { ...live, available: live.available.filter(id => id !== previous.server) }, "rollback")),
  ];
  since = Date.now();
  lab.stop(server);
  const failure = await capture(2);
  check(!failure.uptime.ok && failure.uptime.checks.web?.ok && !failure.uptime.checks.proxy?.ok
    && !failure.uptime.checks.api?.ok && failure.active.server === null, "outage-control");
  const selection = assess(change, failure, "rollback");
  check(!selection.availabilityChecked && selection.server === previous.server && selection.web === previous.web,
    "rollback-selection");
  stages.push({ stage: "rollback", active: failure.active, observedAt: failure.observedAt,
    uptime: failure.uptime, availabilityChecked: false, selected: selection.commit });

  since = Date.now();
  lab.stop(web);
  server = await start(lab, selection.server, "server");
  web = await start(lab, selection.web, "web");
  await confirm("recovered", artifacts.previous.files, 2, previous);
  lab.stop(web);
  lab.stop(server);
  check(state(db, 2).inode === first.inode, "database-replaced");
  return { inputSha256, planSha256, change, runtime, libraries, lockSha256: artifacts.lockSha256,
    publicModules: artifacts.publicCount, stages, refused: { partial, injected },
    recovery: { backup, verified, sameDatabase: true, originalRecords: 1, currentRecords: 2 } };
}

async function main() {
  process.umask(0o077);
  const [action, file, approval, ...extra] = process.argv.slice(2);
  check(file && !extra.length, "arguments");
  if (action === "cleanup" && !approval) return { cleanup: Sandbox.recover(file).cleanup() };
  check(action === "run" && approval, "arguments");
  const config = inputs(pinned(file, approval));
  const lab = Sandbox.open();
  process.stderr.write("Local scratch " + lab.root + "\n");
  function stop() {
    try { lab.cleanup(); } catch { process.stderr.write("Scratch recovery required\n"); }
    process.exit(1);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  let result;
  let cleanup;
  try { result = await drill(lab, config, approval); }
  finally { cleanup = lab.cleanup(); }
  return { ...result, cleanup };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify({ schema: "local-rehearsal/1", ok: true, ...await main() }));
  } catch (error) {
    console.log(JSON.stringify({ schema: "local-rehearsal/1", ok: false,
      error: error instanceof Fault ? error.message : "local-check-failed" }));
    process.exitCode = 1;
  }
}
