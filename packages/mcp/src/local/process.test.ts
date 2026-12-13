import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOOL_NAMES, ProposalCardSchema, TreasuryCardSchema } from "@opensquadron/contracts/agentic";
import { LOCAL_TOKEN_ENV } from "./index.ts";
import { OFFLINE_NOTICE, loadStoredSquadron } from "./source.ts";

const data = await loadStoredSquadron();
const multisig = data.snapshot.multisig;
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const timeout = 30_000;

async function sandbox(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "osq-local-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, TMPDIR: cwd, PATH: dirname(process.execPath) };
  function start(args: string[], token?: string) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...(token === undefined ? {} : { [LOCAL_TOKEN_ENV]: token }) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    const ready = Promise.withResolvers<string>();
    const exited = Promise.withResolvers<number | null>();
    child.stderr.on("data", part => {
      err += part;
      const url = /^Serving (http:\/\/127\.0\.0\.1:\d+\/mcp)$/m.exec(err)?.[1];
      if (url) ready.resolve(url);
    });
    child.stdout.on("data", part => { out += part; });
    child.once("error", exited.reject);
    child.once("close", code => { ready.resolve(""); exited.resolve(code); });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited.promise;
    });
    return { child, ready: ready.promise, exited: exited.promise, logs: () => ({ out, err }) };
  }
  return { cwd, env, start };
}

async function checkReads(client: Client) {
  assert.ok(client.getInstructions()?.includes(OFFLINE_NOTICE));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
  assert.equal(tools.filter(t => t.title?.startsWith("Offline example")).length, 9);
  assert.equal(tools.filter(t => t.title?.startsWith("Unavailable")).length, 4);
  assert.ok(tools.every(t => !t._meta?.["openai/outputTemplate"] && !t._meta?.securitySchemes));
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const read = async (name: string, args: Record<string, unknown> = { multisig }) => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, name);
    assert.ok(JSON.stringify(result.content).includes(OFFLINE_NOTICE), name);
    assert.doesNotMatch(JSON.stringify(result), /opensquadron\.pages\.dev|\/proposals\//);
    return result.structuredContent;
  };
  const list = await read("list_squadrons", {}) as { squadrons: { multisig: string; pendingCount: number }[] };
  assert.deepEqual(list.squadrons.map(s => s.multisig), [multisig]);
  const treasury = TreasuryCardSchema.parse(await read("get_treasury"));
  assert.ok(treasury.link.startsWith("urn:opensquadron:example:"));
  const proposals = await read("list_proposals") as { proposals: { index: string; status: string }[] };
  const pending = proposals.proposals.filter(p => ["active", "approved", "draft"].includes(p.status));
  assert.equal(pending.length, 4);
  assert.equal(treasury.pendingCount, pending.length);
  assert.equal(list.squadrons[0]?.pendingCount, pending.length);
  for (const name of ["get_exposure", "get_positions", "get_policies", "check_compliance"]) await read(name);
  const card = ProposalCardSchema.parse(await read("analyze_proposal", { multisig, index: "6" }));
  assert.equal(card.verdict, "review");
  assert.equal(card.runId, undefined);
  assert.equal(card.status, pending.find(p => p.index === card.index)?.status);
  await read("simulate_hedge", { multisig, symbol: "SOL", targetHedgePct: "36.4" });
  for (const [name, args, hint] of [
    ["analyze_proposal", { multisig, index: "7" }, /index 6/],
    ["simulate_hedge", { multisig, symbol: "SOL", targetHedgePct: "50" }, /36\.4%/],
    ["get_treasury", { multisig: data.snapshot.members[0]!.key }, /unavailable/],
  ] as const) {
    const unavailable = await call(name, args);
    assert.equal(unavailable.isError, true);
    assert.match(JSON.stringify(unavailable.content), hint);
  }
  for (const name of ["draft_transfer", "draft_swap", "draft_perp_order", "submit_proposal"]) {
    const disabled = await call(name, { multisig });
    assert.equal(disabled.isError, true);
    assert.match(JSON.stringify(disabled.content), /read-only/);
  }
}

test("stdio from another directory delivers labeled data for all nine reads and exits on disconnect", { timeout }, async t => {
  const { cwd, env, start } = await sandbox(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "--stdio"], cwd, env, stderr: "pipe" });
  const client = new Client({ name: "local-stdio", version: "1" });
  try {
    await client.connect(transport);
    await checkReads(client);
  } finally { await client.close(); }
  const early = start(["--stdio"]);
  early.child.stdin.end();
  assert.equal(await early.exited, 0);
  assert.equal(early.logs().out.length, 0);
});

test("HTTP child supports actual MCP requests, refuses wrong bearer, handles port conflict and closes on SIGTERM", { timeout }, async t => {
  const { start } = await sandbox(t);
  const secret = randomBytes(32).toString("hex");
  const http = start(["--http", "--port", "0"], secret);
  const url = await http.ready;
  assert.ok(url);
  assert.equal((await fetch(url, { method: "POST", headers: { Authorization: "Bearer wrong" } })).status, 401);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` }, redirect: "error" },
  });
  const client = new Client({ name: "local-http", version: "1" });
  try {
    await client.connect(transport);
    await checkReads(client);
    const conflict = start(["--http", "--port", new URL(url).port], secret);
    assert.equal(await conflict.exited, 2);
    assert.ok(conflict.logs().err.includes("already in use"));
    assert.equal(conflict.logs().err.includes(secret), false);
  } finally {
    await client.close();
    http.child.kill("SIGTERM");
  }
  assert.equal(await http.exited, 0);
  assert.equal(http.logs().out.length, 0);
  assert.equal(http.logs().err.includes(secret), false);
  assert.ok(http.logs().err.includes(OFFLINE_NOTICE));
  await assert.rejects(fetch(url, { method: "POST", signal: AbortSignal.timeout(2_000) }));
});

test("the list and help commands work offline and unattended HTTP never prints or invents a token", { timeout }, async t => {
  const { start } = await sandbox(t);
  const list = start(["--list"]);
  assert.equal(await list.exited, 0);
  assert.ok(list.logs().out.includes(OFFLINE_NOTICE));
  assert.match(list.logs().out, /13 tools · 9 available/);
  assert.match(list.logs().out, /36\.4%/);
  assert.match(list.logs().out, /index 6/);
  const help = start(["--help"]);
  assert.equal(await help.exited, 0);
  assert.ok(help.logs().out.includes(LOCAL_TOKEN_ENV));
  const closed = start(["--list"]);
  closed.child.stdout.destroy();
  assert.equal(await closed.exited, 0);
  assert.equal(closed.logs().err.includes("EPIPE"), false);
  for (const value of [undefined, "", "short", "x ".repeat(32)]) {
    const failed = start(["--http", "--port", "0"], value);
    assert.equal(await failed.exited, 2);
    assert.equal(failed.logs().out.length, 0);
    assert.ok(failed.logs().err.includes(LOCAL_TOKEN_ENV));
    assert.equal(/Serving |[a-f0-9]{64}/.test(failed.logs().err), false);
    if (value) assert.equal(failed.logs().err.includes(value), false);
  }
});
