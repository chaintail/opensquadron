import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";

const entry = new URL("./index.ts", import.meta.url);

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  probe.close();
  await once(probe, "close");
  return address.port;
}

test("the entry file boots, mounts its routes, serves and stops on SIGTERM", { timeout: 30_000 }, async () => {
  const port = await freePort();
  // A loopback RPC that refuses connections and an in-memory database: nothing leaves this host.
  const child = spawn(process.execPath, [entry.pathname], {
    env: { PATH: process.env.PATH ?? "", PORT: String(port), HOST: "127.0.0.1", SIWS_ORIGIN: `http://127.0.0.1:${port}/`,
      DATABASE_PATH: ":memory:", RPC_URL: "http://127.0.0.1:9/" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  try {
    const listening = new Promise<void>((resolve, reject) => {
      const check = () => { if (stdout.includes("OpenSquadron server listening.")) resolve(); };
      child.stdout.on("data", check);
      void exited.then(([code]) => reject(new Error(`server exited with ${code} before listening: ${stderr}`)));
    });
    await listening;
    const health = await fetch(`http://127.0.0.1:${port}/v1/health`);
    assert.equal(health.status, 200);
    // A folder-registered router that imports the entry file answers too.
    const calls = await fetch(`http://127.0.0.1:${port}/v1/market/calls`);
    assert.equal(calls.status, 200);
    assert.deepEqual(await calls.json(), []);
    // Mounted MCP OAuth metadata answers and unauthenticated MCP tool calls are refused.
    const prm = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`);
    assert.equal(prm.status, 200);
    const prmBody = await prm.json() as { resource: string };
    assert.equal(prmBody.resource, `http://127.0.0.1:${port}/mcp`);
    const unauthMcp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_squadrons", arguments: {} } }),
    });
    assert.equal(unauthMcp.status, 401);
    assert.match(unauthMcp.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  const [code, signal] = await exited;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /unsettled top-level await/);
});
