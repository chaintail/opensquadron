import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Address } from "@opensquadron/contracts";
import { AgentKeyService } from "../agent-host/keys/index.ts";
import { AgentHost } from "../agent-host/runner/index.ts";
import { loadConfig, startServer } from "./index.ts";

// A loopback RPC that refuses connections and an in-memory database: nothing leaves this host.
const config = () => loadConfig({ PORT: "38002", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example",
  RPC_URL: "http://127.0.0.1:9/" });

function health(socketPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ socketPath, path: "/v1/health" }, (res) => { res.resume(); resolve(res.statusCode ?? 0); })
      .on("error", reject).end();
  });
}

test("the server starts and stops cleanly without an agent configuration", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-off-"));
  try {
    const socketPath = join(dir, "server.sock");
    const runtime = await startServer(config(), { socketPath, agent: { env: {} } });
    assert.equal(runtime.agentHost, undefined);
    assert.equal(await health(socketPath), 200);
    await runtime.close();
    assert.equal(runtime.server.listening, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the server starts its agent schedule with an agent configuration and stops it on close", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-on-"));
  try {
    const env = { AGENT_KEY_SECRET: randomBytes(32).toString("hex"), AGENT_KEYS_DIR: join(dir, "keys") };
    // A squadron with an agent key but no policy: every poll skips it, start-up does not depend on it.
    AgentKeyService.fromEnv(env).create("11111111111111111111111111111111" as Address);
    const socketPath = join(dir, "server.sock");
    const runtime = await startServer(config(), { socketPath, agent: { env, intervalMs: 100 } });
    assert.ok(runtime.agentHost instanceof AgentHost);
    assert.equal(await health(socketPath), 200);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(await runtime.agentHost.pollAll(), { squadrons: 0, proposed: 0, advised: 0, errors: [] });
    await runtime.close();
    assert.equal(runtime.server.listening, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
