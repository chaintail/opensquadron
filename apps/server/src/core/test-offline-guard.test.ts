import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import {
  OfflineNetworkGuardError,
  captureOfflineNetworkViolations,
  isLoopbackHost,
} from "./test-offline-guard.ts";

const GUARD_PATH = fileURLToPath(new URL("./test-offline-guard.ts", import.meta.url));

test("offline network guard identifies loopback vs non-loopback hosts", () => {
  for (const host of [undefined, "", "127.0.0.1", "127.0.0.2", "127.255.255.254", "::1", "[::1]", "::ffff:127.0.0.1", "localhost", "LOCALHOST"]) {
    assert.equal(isLoopbackHost(host), true, `expected ${String(host)} to be loopback`);
  }
  for (const host of ["192.0.2.1", "1.1.1.1", "10.0.0.1", "api.mainnet-beta.solana.com", "lite-api.jup.ag", "127.0.0.999", "localhost.example.com", "2001:db8::1"]) {
    assert.equal(isLoopbackHost(host), false, `expected ${host} to be non-loopback`);
  }
});

test("offline network guard blocks TCP, TLS, UDP and fetch to non-loopback addresses while allowing loopback and Unix sockets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-offline-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { violations } = await captureOfflineNetworkViolations(async () => {
    assert.throws(
      () => net.connect({ host: "192.0.2.1", port: 80 }),
      (e: unknown) => e instanceof OfflineNetworkGuardError && e.kind === "tcp",
    );
    assert.throws(
      () => tls.connect({ host: "api.mainnet-beta.solana.com", port: 443 }),
      (e: unknown) => e instanceof OfflineNetworkGuardError && e.kind === "tls",
    );
    const udp = dgram.createSocket("udp4");
    t.after(() => udp.close());
    assert.throws(
      () => udp.send(Buffer.from("x"), 53, "192.0.2.1"),
      (e: unknown) => e instanceof OfflineNetworkGuardError && e.kind === "udp",
    );
    await assert.rejects(
      fetch("https://api.mainnet-beta.solana.com/"),
      (e: unknown) => e instanceof OfflineNetworkGuardError && e.kind === "fetch",
    );
  });

  assert.equal(violations.length, 4);
  assert.deepEqual(
    violations.map((v) => v.kind),
    ["tcp", "tls", "udp", "fetch"],
  );

  // Loopback HTTP server and Unix domain socket both succeed without triggering violations.
  const tcpServer = createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
  await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => tcpServer.close(() => resolve())));
  const port = (tcpServer.address() as net.AddressInfo).port;
  const tcpRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(tcpRes.status, 200);
  assert.equal(await tcpRes.text(), "ok");

  const sockPath = join(dir, "local.sock");
  const unixServer = net.createServer((s) => { s.end("hi"); });
  await new Promise<void>((resolve) => unixServer.listen(sockPath, resolve));
  t.after(() => new Promise<void>((resolve) => unixServer.close(() => resolve())));
  const unixText = await new Promise<string>((resolve, reject) => {
    const client = net.connect(sockPath);
    let data = "";
    client.on("data", (chunk) => { data += chunk.toString(); });
    client.on("end", () => resolve(data));
    client.on("error", reject);
  });
  assert.equal(unixText, "hi");
});

test("offline network guard fails a node --test run even when application code catches the socket error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-offline-guard-sub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const probeTest = join(dir, "leaky.test.ts");
  writeFileSync(
    probeTest,
    [
      'import net from "node:net";',
      'import { test } from "node:test";',
      `import ${JSON.stringify(GUARD_PATH)};`,
      'test("swallowed non-loopback socket still fails the test process", () => {',
      '  try { net.connect({ host: "192.0.2.1", port: 80 }); } catch {}',
      "});",
    ].join("\n"),
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ["--test", probeTest], { encoding: "utf8", env: childEnv });
  assert.notEqual(res.status, 0, `expected non-zero exit when a test opens a non-loopback socket: stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr + res.stdout, /offline-network-guard/);
});
