import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFailureLine } from "./start-failure.ts";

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

test("start failure line names the error class and a short identifier code, never the message", () => {
  // Stands in for a credential inside an error message (for example a provider URL with its key).
  const secret = `https://rpc.example.invalid/${randomBytes(24).toString("hex")}`;
  const sqlite = Object.assign(new Error(`attempt to write a readonly database at ${secret}`), { code: "ERR_SQLITE_ERROR" });
  const line = startFailureLine(sqlite);
  assert.equal(line, "OpenSquadron server failed to start (class=Error code=ERR_SQLITE_ERROR). Check configuration, database permissions and port allocation.");
  assert.ok(!line.includes(secret));

  class ConfigError extends Error {}
  assert.match(startFailureLine(Object.assign(new ConfigError(secret), { code: "EADDRINUSE" })), /\(class=ConfigError code=EADDRINUSE\)/);
  assert.match(startFailureLine(new TypeError(secret)), /\(class=TypeError\)\./);

  // A code that is not a short identifier is left out: it could be a value.
  for (const code of [secret, "has space", "a-b", "x".repeat(41), "", 5]) {
    const out = startFailureLine(Object.assign(new Error(secret), { code }));
    assert.equal(out, "OpenSquadron server failed to start (class=Error). Check configuration, database permissions and port allocation.");
  }
  // Non-objects and objects without a usable class print only the generic sentence.
  assert.equal(startFailureLine(secret), "OpenSquadron server failed to start. Check configuration, database permissions and port allocation.");
  assert.equal(startFailureLine(undefined), "OpenSquadron server failed to start. Check configuration, database permissions and port allocation.");
  assert.equal(startFailureLine(Object.create(null)), "OpenSquadron server failed to start. Check configuration, database permissions and port allocation.");
});

test("the entry file prints the class and code of a database start failure on one line", { timeout: 30_000 }, async () => {
  // The deployed incident: the database file is the server's own, but its directory is not writable, so SQLite
  // cannot create its journal ("attempt to write a readonly database", code ERR_SQLITE_ERROR).
  const dir = mkdtempSync(join(tmpdir(), "osq-start-fail-"));
  writeFileSync(join(dir, "opensquadron.sqlite"), "", { mode: 0o600 });
  chmodSync(dir, 0o500);
  const port = await freePort();
  try {
    const child = spawn(process.execPath, [entry.pathname], {
      env: { PATH: process.env.PATH ?? "", PORT: String(port), HOST: "127.0.0.1", SIWS_ORIGIN: "https://app.opensquadron.com",
        DATABASE_PATH: join(dir, "opensquadron.sqlite"), RPC_URL: "http://127.0.0.1:9/" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code] = await once(child, "exit") as [number | null];
    assert.equal(code, 1, stdout + stderr);
    const lines = stderr.split("\n").filter(line => line.startsWith("OpenSquadron server failed to start"));
    assert.deepEqual(lines, ["OpenSquadron server failed to start (class=Error code=ERR_SQLITE_ERROR). Check configuration, database permissions and port allocation."]);
    assert.ok(!stderr.includes(dir), "the database path must not be printed");
    assert.ok(!stderr.includes("readonly database"), "the error message must not be printed");
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
