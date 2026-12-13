import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, startServer } from "../src/core/index.ts";

const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(OPS_DIR, "../../..");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function generateTlsMaterial(dir: string, hostname: string): { certPath: string; keyPath: string } {
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
    ],
    { stdio: "ignore" },
  );
  return { certPath, keyPath };
}

function runAsync(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(command, args, { encoding: "utf8", env }, (error, stdout, stderr) => {
      const code = error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0;
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

test("entrypoint.sh strips blank server.env entries so loadConfig defaults apply safely", () => {
  const example = readFileSync(join(OPS_DIR, "server.env.example"), "utf8");
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const line of example.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=$/.exec(line);
    if (match) env[match[1]!] = "";
  }
  env.HOST = "127.0.0.1";
  env.PORT = "27461";
  env.DATABASE_PATH = ":memory:";
  env.SIWS_ORIGIN = "https://app.opensquadron.com";
  // Special shell metacharacters in values must stay data, never execute.
  const sentinelDir = makeTempDir("osq-entry-");
  const markerFile = join(sentinelDir, "should-not-exist");
  env.CMC_GATE_FILE = `$(touch ${markerFile})`;

  try {
    const script = [
      "import { loadConfig } from './apps/server/src/core/index.ts';",
      "const cfg = loadConfig(process.env);",
      "console.log(JSON.stringify({ host: cfg.host, port: cfg.port, origin: cfg.siwsOrigin, rpc: cfg.rpcUrl, gate: process.env.CMC_GATE_FILE, umask: process.umask(), hasTrustedPeer: 'TRUSTED_PROXY_PEER' in process.env, hasBriefingsDir: 'AGENT_BRIEFINGS_DIR' in process.env, hasBriefingInterval: 'AGENT_BRIEFING_INTERVAL_MS' in process.env, hasAgentSquadrons: 'AGENT_SQUADRONS' in process.env, agentSquadrons: cfg.agentSquadrons }));",
    ].join(" ");
    const run = spawnSync(join(OPS_DIR, "entrypoint.sh"), [process.execPath, "--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `entrypoint failed: ${run.stderr}`);
    const out = JSON.parse(run.stdout.trim()) as {
      host: string;
      port: number;
      origin: string;
      rpc: string;
      gate: string;
      umask: number;
      hasTrustedPeer: boolean;
      hasBriefingsDir: boolean;
      hasBriefingInterval: boolean;
      hasAgentSquadrons: boolean;
      agentSquadrons: string[];
    };
    assert.equal(out.host, "127.0.0.1");
    assert.equal(out.port, 27461);
    assert.equal(out.origin, "https://app.opensquadron.com");
    assert.equal(out.rpc, "https://api.mainnet-beta.solana.com");
    assert.equal(out.gate, `$(touch ${markerFile})`);
    assert.equal(out.umask, 0o077);
    assert.equal(out.hasTrustedPeer, false, "blank TRUSTED_PROXY_PEER must be unset by entrypoint.sh");
    assert.equal(out.hasBriefingsDir, false, "blank AGENT_BRIEFINGS_DIR must be unset by entrypoint.sh");
    assert.equal(out.hasBriefingInterval, false, "blank AGENT_BRIEFING_INTERVAL_MS must be unset by entrypoint.sh");
    assert.equal(out.hasAgentSquadrons, false, "blank AGENT_SQUADRONS must be unset by entrypoint.sh");
    assert.deepEqual(out.agentSquadrons, []);

    // Non-blank values for those variables must be preserved intact.
    const populatedEnv = {
      ...env,
      TRUSTED_PROXY_PEER: "172.18.0.1",
      AGENT_BRIEFINGS_DIR: "/var/lib/opensquadron/agent-briefings",
      AGENT_BRIEFING_INTERVAL_MS: "3600000",
      AGENT_SQUADRONS: "11111111111111111111111111111112",
    };
    const keepScript = "console.log(JSON.stringify({ peer: process.env.TRUSTED_PROXY_PEER, dir: process.env.AGENT_BRIEFINGS_DIR, interval: process.env.AGENT_BRIEFING_INTERVAL_MS, squadrons: process.env.AGENT_SQUADRONS }));";
    const keepRun = spawnSync(join(OPS_DIR, "entrypoint.sh"), [process.execPath, "--input-type=module", "-e", keepScript], {
      cwd: REPO_ROOT,
      env: populatedEnv,
      encoding: "utf8",
    });
    assert.equal(keepRun.status, 0, `entrypoint failed with populated vars: ${keepRun.stderr}`);
    assert.deepEqual(JSON.parse(keepRun.stdout.trim()), {
      peer: "172.18.0.1",
      dir: "/var/lib/opensquadron/agent-briefings",
      interval: "3600000",
      squadrons: "11111111111111111111111111111112",
    });
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("health.sh verifies real server /v1/health locally and over TLS with Cloudflare Access headers", async () => {
  const dir = makeTempDir("osq-health-");
  const localSock = join(dir, "local.sock");
  const remoteSock = join(dir, "remote.sock");
  const missingSock = join(dir, "missing.sock");
  const healthScript = join(OPS_DIR, "health.sh");

  const config = loadConfig({
    PORT: "27461",
    RPC_URL: "http://127.0.0.1:9/",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://app.opensquadron.com",
  });
  const runtime = await startServer(config, { socketPath: localSock });

  const { certPath, keyPath } = generateTlsMaterial(dir, "api.opensquadron.com");
  const expectedId = randomBytes(8).toString("hex");
  const expectedSecret = randomBytes(12).toString("hex");
  let remoteMode: "require-access" | "redirect" | "redirect-self" | "redirect-other" | "html" = "require-access";
  let seenId: string | undefined;
  let seenSecret: string | undefined;

  const remoteServer = createHttpsServer(
    { cert: readFileSync(certPath), key: readFileSync(keyPath) },
    (req, res) => {
      seenId = typeof req.headers["cf-access-client-id"] === "string" ? req.headers["cf-access-client-id"] : undefined;
      seenSecret = typeof req.headers["cf-access-client-secret"] === "string" ? req.headers["cf-access-client-secret"] : undefined;
      if (remoteMode === "redirect") {
        res.writeHead(302, { Location: "https://opensquadron.cloudflareaccess.com/cdn-cgi/access/login" });
        res.end();
        return;
      }
      if (remoteMode === "redirect-self") {
        res.writeHead(302, { Location: "https://api.opensquadron.com/cdn-cgi/access/login?kid=test" });
        res.end();
        return;
      }
      if (remoteMode === "redirect-other") {
        res.writeHead(302, { Location: "https://other.example/login" });
        res.end();
        return;
      }
      if (remoteMode === "html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body>login</body></html>");
        return;
      }
      if (seenId !== expectedId || seenSecret !== expectedSecret) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: "0.1.0", slot: null, providers: [{ id: "primary", kind: "rpc", ok: false, reason: "not_checked" }] }));
    },
  );
  await new Promise<void>((resolveListen, rejectListen) => {
    remoteServer.once("error", rejectListen);
    remoteServer.listen(remoteSock, () => resolveListen());
  });

  try {
    // 1. Local check against real server succeeds with one PASS line.
    const localPass = await runAsync(healthScript, ["--local-socket", localSock]);
    assert.equal(localPass.status, 0, `expected local PASS, got: ${localPass.stdout} ${localPass.stderr}`);
    const localLines = localPass.stdout.trim().split("\n");
    assert.equal(localLines.length, 1);
    assert.match(localLines[0]!, /^PASS local=200 version=0\.1\.0$/);

    // 2. Local + HTTPS host with Cloudflare Access headers succeeds and never prints header values.
    const bothPass = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "api.opensquadron.com"],
      {
        PATH: process.env.PATH ?? "",
        CF_ACCESS_CLIENT_ID: expectedId,
        CF_ACCESS_CLIENT_SECRET: expectedSecret,
      },
    );
    assert.equal(bothPass.status, 0, `expected combined PASS, got: ${bothPass.stdout} ${bothPass.stderr}`);
    assert.equal(seenId, expectedId);
    assert.equal(seenSecret, expectedSecret);
    assert.equal(bothPass.stdout.trim().split("\n").length, 1);
    assert.match(bothPass.stdout.trim(), /^PASS local=200 https:\/\/api\.opensquadron\.com\/v1\/health=200 version=0\.1\.0$/);
    assert.ok(!bothPass.stdout.includes(expectedSecret) && !bothPass.stderr.includes(expectedSecret));
    assert.ok(!bothPass.stdout.includes(expectedId) && !bothPass.stderr.includes(expectedId));

    // 3. Missing Access headers triggers 403 -> one-line FAIL.
    const missingAuth = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(missingAuth.status, 1);
    assert.equal(missingAuth.stdout.trim().split("\n").length, 1);
    assert.match(missingAuth.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=403_access_or_auth$/);

    // 4. Incomplete Access env (only one var set) -> one-line FAIL.
    const halfAuth = await runAsync(
      healthScript,
      ["--local-socket", localSock, "api.opensquadron.com"],
      { PATH: process.env.PATH ?? "", CF_ACCESS_CLIENT_ID: expectedId },
    );
    assert.equal(halfAuth.status, 1);
    assert.equal(halfAuth.stdout.trim(), "FAIL access_headers=incomplete");

    // 5. Cloudflare Access 302 redirect -> one-line FAIL by default (redirects not followed).
    remoteMode = "redirect";
    const redirectFail = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectFail.status, 1);
    assert.match(redirectFail.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=302_access_or_auth$/);

    // 5b. With --allow-access-redirect and no token, Access login redirects pass as protected_not_checked.
    const redirectAllowed = await runAsync(
      healthScript,
      ["--allow-access-redirect", "--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectAllowed.status, 0, redirectAllowed.stdout + redirectAllowed.stderr);
    assert.match(redirectAllowed.stdout.trim(), /^PASS local=200 https:\/\/api\.opensquadron\.com\/v1\/health=protected_not_checked version=0\.1\.0$/);

    // 5c. Host-local Access login path also counts as Access login redirect without a token.
    remoteMode = "redirect-self";
    const redirectSelfAllowed = await runAsync(
      healthScript,
      ["--allow-access-redirect", "--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectSelfAllowed.status, 0);
    assert.match(redirectSelfAllowed.stdout.trim(), /^PASS local=200 https:\/\/api\.opensquadron\.com\/v1\/health=protected_not_checked version=0\.1\.0$/);

    // 5d. With a service token supplied, a 302 redirect to Access login STILL fails (token rejected).
    remoteMode = "redirect";
    const redirectWithTokenFail = await runAsync(
      healthScript,
      ["--allow-access-redirect", "--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "", CF_ACCESS_CLIENT_ID: expectedId, CF_ACCESS_CLIENT_SECRET: expectedSecret },
    );
    assert.equal(redirectWithTokenFail.status, 1);
    assert.match(redirectWithTokenFail.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=302_access_or_auth$/);

    // 5e. A 302 redirect to a non-Access URL fails even with --allow-access-redirect.
    remoteMode = "redirect-other";
    const redirectOtherFail = await runAsync(
      healthScript,
      ["--allow-access-redirect", "--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectOtherFail.status, 1);
    assert.match(redirectOtherFail.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=302_access_or_auth$/);

    // 6. HTTP 200 HTML response instead of HealthResponse JSON -> one-line FAIL.
    remoteMode = "html";
    const htmlFail = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com/v1/health"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(htmlFail.status, 1);
    assert.match(htmlFail.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=200_invalid_health_json$/);

    // 7. Unreachable local endpoint -> one-line FAIL.
    const localFail = await runAsync(healthScript, ["--local-socket", missingSock, "--timeout", "2"]);
    assert.equal(localFail.status, 1);
    assert.equal(localFail.stdout.trim().split("\n").length, 1);
    assert.match(localFail.stdout.trim(), /^FAIL local=curl_exit_/);
  } finally {
    await new Promise<void>((resolveClose) => remoteServer.close(() => resolveClose()));
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh --check reports fixed project name, old-container removal, --access-env and --doh without exposing values", () => {
  const dir = makeTempDir("osq-deploy-");
  const envFile = join(dir, "server.env");
  const accessEnvFile = join(dir, "access.env");
  const dummyVal = randomBytes(12).toString("hex");
  const accessId = randomBytes(8).toString("hex");
  const accessSecret = randomBytes(12).toString("hex");
  writeFileSync(envFile, `SIWS_ORIGIN=https://app.opensquadron.com\nHELIUS_RPC_URL=https://rpc.example.invalid/${dummyVal}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  writeFileSync(accessEnvFile, `CF_ACCESS_CLIENT_ID=${accessId}\nCF_ACCESS_CLIENT_SECRET=${accessSecret}\n`, { mode: 0o600 });
  chmodSync(accessEnvFile, 0o600);
  // A docker that fails every call: this test never reaches the host's Docker daemon or its volumes.
  const fakeBin = join(dir, "bin");
  execFileSync("mkdir", ["-p", fakeBin]);
  writeFileSync(join(fakeBin, "docker"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  chmodSync(join(fakeBin, "docker"), 0o755);
  const isolatedPath = `${fakeBin}:${process.env.PATH ?? ""}`;
  const isolatedEnv = { ...process.env, PATH: isolatedPath };

  try {
    const checkOk = spawnSync(
      join(OPS_DIR, "deploy.sh"),
      ["--check", "--env-file", envFile, "--access-env", accessEnvFile, "--doh", "https://1.1.1.1/dns-query"],
      { encoding: "utf8", env: isolatedEnv },
    );
    assert.equal(checkOk.status, 0, `deploy.sh --check failed: ${checkOk.stderr}`);
    assert.match(checkOk.stdout, /project_name:\s+opensquadron-server/);
    assert.match(checkOk.stdout, /container_name:\s+opensquadron-server/);
    assert.match(checkOk.stdout, /docker stop opensquadron-server && docker rm opensquadron-server/);
    assert.match(checkOk.stdout, /listen_local:\s+127\.0\.0\.1:27461/);
    assert.match(checkOk.stdout, /env_file:.*status: ok/);
    assert.match(checkOk.stdout, /access_env:.*status: ok/);
    assert.match(checkOk.stdout, /doh_url:\s+https:\/\/1\.1\.1\.1\/dns-query/);
    assert.match(checkOk.stdout, /--doh https:\/\/1\.1\.1\.1\/dns-query/);
    assert.match(checkOk.stdout, /api_host:\s+api\.opensquadron\.com/);
    assert.match(checkOk.stdout, /legacy_host:\s+sq-api\.claude\.do/);
    assert.match(checkOk.stdout, /mcp_endpoint:\s+https:\/\/app\.opensquadron\.com\/mcp/);
    assert.match(checkOk.stdout, /oauth_issuer:\s+https:\/\/app\.opensquadron\.com/);
    assert.match(checkOk.stdout, /tunnel_id:\s+00000000-0000-0000-0000-000000000000/);
    assert.ok(!checkOk.stdout.includes(dummyVal), "deploy.sh --check must never print values from server.env");
    assert.ok(!checkOk.stdout.includes(accessId), "deploy.sh --check must never print CF_ACCESS_CLIENT_ID");
    assert.ok(!checkOk.stdout.includes(accessSecret), "deploy.sh --check must never print CF_ACCESS_CLIENT_SECRET");

    const checkNoAccess = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      encoding: "utf8",
      env: { PATH: isolatedPath },
    });
    assert.equal(checkNoAccess.status, 0);
    assert.match(checkNoAccess.stdout, /protected, not checked/);
    assert.match(checkNoAccess.stdout, /--allow-access-redirect/);

    chmodSync(envFile, 0o644);
    const checkPerm = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], { encoding: "utf8", env: isolatedEnv });
    assert.equal(checkPerm.status, 0);
    assert.match(checkPerm.stdout, /status: mode_644_expected_600/);

    chmodSync(accessEnvFile, 0o644);
    const checkAccessPerm = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile, "--access-env", accessEnvFile], { encoding: "utf8", env: isolatedEnv });
    assert.equal(checkAccessPerm.status, 0);
    assert.match(checkAccessPerm.stdout, /access_env:.*status: mode_644_expected_600/);

    const badDoh = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--doh", "http://1.1.1.1/dns-query"], { encoding: "utf8" });
    assert.equal(badDoh.status, 2);

    const noArgs = spawnSync(join(OPS_DIR, "deploy.sh"), [], { encoding: "utf8" });
    assert.equal(noArgs.status, 2);

    const deploySrc = readFileSync(join(OPS_DIR, "deploy.sh"), "utf8");
    assert.ok(!/\brm\s+[^\n;#]*(?:\$|`)/.test(deploySrc), "deploy.sh must never invoke rm with a shell variable or substitution");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh --apply removes an old-project container, passes --access-env and --doh, and treats Access redirects without a token as protected", async () => {
  const dir = makeTempDir("osq-apply-");
  const envFile = join(dir, "server.env");
  const accessEnvFile = join(dir, "access.env");
  const fakeBin = join(dir, "bin");
  const dockerLog = join(dir, "docker.log");
  const curlLog = join(dir, "curl.log");
  const localSock = join(dir, "local.sock");
  const remoteSock = join(dir, "remote.sock");
  const expectedId = randomBytes(8).toString("hex");
  const expectedSecret = randomBytes(12).toString("hex");

  execFileSync("mkdir", ["-p", fakeBin]);
  writeFileSync(envFile, "SIWS_ORIGIN=https://app.opensquadron.com\n", { mode: 0o600 });
  chmodSync(envFile, 0o600);
  writeFileSync(accessEnvFile, `CF_ACCESS_CLIENT_ID=${expectedId}\nCF_ACCESS_CLIENT_SECRET=${expectedSecret}\n`, { mode: 0o600 });
  chmodSync(accessEnvFile, 0o600);

  // Fake docker CLI records commands and simulates an existing container under FAKE_OLD_PROJECT.
  const fakeDocker = join(fakeBin, "docker");
  writeFileSync(
    fakeDocker,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}`,
      'if [ "$1" = "compose" ] && [ "${2:-}" = "version" ]; then echo "Docker Compose version v2.29.0"; exit 0; fi',
      'if [ "$1" = "container" ] && [ "${2:-}" = "inspect" ]; then',
      '  if [ -z "${FAKE_EXISTING_PROJECT:-}" ]; then exit 1; fi',
      '  if [ "${3:-}" = "-f" ]; then printf "%s\\n" "$FAKE_EXISTING_PROJECT"; fi',
      "  exit 0",
      "fi",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fakeDocker, 0o755);

  const config = loadConfig({ PORT: "27461", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://app.opensquadron.com" });
  const runtime = await startServer(config, { socketPath: localSock });
  const { certPath, keyPath } = generateTlsMaterial(dir, "api.opensquadron.com");

  let mode: "require-access" | "redirect" = "require-access";
  let seenId: string | undefined;
  let seenSecret: string | undefined;
  const remoteServer = createHttpsServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, (req, res) => {
    seenId = typeof req.headers["cf-access-client-id"] === "string" ? req.headers["cf-access-client-id"] : undefined;
    seenSecret = typeof req.headers["cf-access-client-secret"] === "string" ? req.headers["cf-access-client-secret"] : undefined;
    if (mode === "redirect") {
      res.writeHead(302, { Location: "https://opensquadron.cloudflareaccess.com/cdn-cgi/access/login" });
      res.end();
      return;
    }
    if (seenId !== expectedId || seenSecret !== expectedSecret) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: "0.1.0", slot: null, providers: [] }));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    remoteServer.once("error", rejectListen);
    remoteServer.listen(remoteSock, () => resolveListen());
  });

  try {
    // 1. Old Compose project "ops" is stopped and removed by fixed container name before compose up;
    // --access-env authenticates the public health check without printing secrets.
    const applyWithAccess = await runAsync(
      join(OPS_DIR, "deploy.sh"),
      ["--apply", "--no-pull", "--env-file", envFile, "--access-env", accessEnvFile, "--host", "api.opensquadron.com"],
      {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_EXISTING_PROJECT: "ops",
        OPENSQUADRON_LOCAL_SOCKET: localSock,
        OPENSQUADRON_REMOTE_SOCKET: remoteSock,
        OPENSQUADRON_HEALTH_CACERT: certPath,
      },
    );
    assert.equal(applyWithAccess.status, 0, applyWithAccess.stdout + applyWithAccess.stderr);
    assert.equal(seenId, expectedId);
    assert.equal(seenSecret, expectedSecret);
    assert.match(applyWithAccess.stdout, /PASS local=200 https:\/\/api\.opensquadron\.com\/v1\/health=200/);
    assert.ok(!applyWithAccess.stdout.includes(expectedId) && !applyWithAccess.stderr.includes(expectedId));
    assert.ok(!applyWithAccess.stdout.includes(expectedSecret) && !applyWithAccess.stderr.includes(expectedSecret));
    const ops1 = readFileSync(dockerLog, "utf8").trim().split("\n");
    const stopIdx = ops1.findIndex((l) => l === "stop opensquadron-server");
    const rmIdx = ops1.findIndex((l) => l === "rm opensquadron-server");
    const upIdx = ops1.findIndex((l) => l.includes(" up -d --remove-orphans"));
    assert.ok(stopIdx >= 0 && rmIdx > stopIdx && upIdx > rmIdx, `unexpected docker order: ${ops1.join(" | ")}`);

    // 2. Existing container already under project "opensquadron-server" is NOT removed;
    // without --access-env, a Cloudflare Access 302 login redirect passes as "protected, not checked".
    writeFileSync(dockerLog, "");
    mode = "redirect";
    const applyNoAccess = await runAsync(
      join(OPS_DIR, "deploy.sh"),
      ["--apply", "--no-pull", "--env-file", envFile, "--host", "api.opensquadron.com"],
      {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_EXISTING_PROJECT: "opensquadron-server",
        OPENSQUADRON_LOCAL_SOCKET: localSock,
        OPENSQUADRON_REMOTE_SOCKET: remoteSock,
        OPENSQUADRON_HEALTH_CACERT: certPath,
      },
    );
    assert.equal(applyNoAccess.status, 0, applyNoAccess.stdout + applyNoAccess.stderr);
    assert.match(applyNoAccess.stdout, /protected_not_checked/);
    assert.match(applyNoAccess.stdout, /protected, not checked/);
    const ops2 = readFileSync(dockerLog, "utf8");
    assert.ok(!ops2.includes("rm opensquadron-server"), "must not remove container already under project opensquadron-server");

    // 3. --doh is passed through from deploy.sh -> health.sh -> curl --doh-url.
    const realCurl = execFileSync("which", ["curl"], { encoding: "utf8" }).trim();
    const fakeCurl = join(fakeBin, "curl");
    writeFileSync(
      fakeCurl,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> ${JSON.stringify(curlLog)}`,
        'args=()',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--doh-url" ]; then shift 2; continue; fi',
        '  args+=("$1"); shift',
        "done",
        `exec ${JSON.stringify(realCurl)} "\${args[@]}"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(fakeCurl, 0o755);
    const applyDoh = await runAsync(
      join(OPS_DIR, "deploy.sh"),
      ["--apply", "--no-pull", "--env-file", envFile, "--doh", "https://1.1.1.1/dns-query", "--host", "api.opensquadron.com"],
      {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        OPENSQUADRON_LOCAL_SOCKET: localSock,
        OPENSQUADRON_REMOTE_SOCKET: remoteSock,
        OPENSQUADRON_HEALTH_CACERT: certPath,
      },
    );
    assert.equal(applyDoh.status, 0, applyDoh.stdout + applyDoh.stderr);
    assert.match(readFileSync(curlLog, "utf8"), /--doh-url https:\/\/1\.1\.1\.1\/dns-query/);
  } finally {
    await new Promise<void>((resolveClose) => remoteServer.close(() => resolveClose()));
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AG-22: atomic resumable migration executes real marker, staging, DB checksum, resume and foreign-file refusal logic on temp directories via stubbed docker", async () => {
  const dir = makeTempDir("osq-ag22-");
  const envFile = join(dir, "server.env");
  const fakeBin = join(dir, "bin");
  const dockerLog = join(dir, "docker.log");
  const legacyDir = join(dir, "vol-legacy");
  const newDir = join(dir, "vol-new");
  const localSock = join(dir, "local.sock");
  const remoteSock = join(dir, "remote.sock");

  execFileSync("mkdir", ["-p", fakeBin, join(legacyDir, "agent-keys")]);
  writeFileSync(envFile, "SIWS_ORIGIN=https://app.opensquadron.com\n", { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const dbContent = "SQLite format 3\0opensquadron-state-v1-payload-1234567890";
  const keyContent = "{\"version\":1,\"sealed\":\"ciphertext\"}";
  writeFileSync(join(legacyDir, "opensquadron.sqlite"), dbContent, { mode: 0o600 });
  writeFileSync(join(legacyDir, "agent-keys", "squad1.json"), keyContent, { mode: 0o600 });
  const expectedFiles = 2;
  const expectedBytes = Buffer.byteLength(dbContent) + Buffer.byteLength(keyContent);

  // Directory-backed stubbed docker: actually runs deploy.sh's embedded node/sh migration commands
  // with `/from` -> legacyDir and `/to` (or `/data`) -> mapped temp directory, never touching Docker!
  const fakeDocker = join(fakeBin, "docker");
  writeFileSync(
    fakeDocker,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}`,
      'if [ "$1" = "compose" ] && [ "${2:-}" = "version" ]; then echo "Docker Compose version v2.29.0"; exit 0; fi',
      'if [ "$1" = "compose" ]; then exit 0; fi',
      'if [ "$1" = "container" ] && [ "${2:-}" = "inspect" ]; then',
      '  if [ -z "${FAKE_EXISTING_PROJECT:-}" ]; then exit 1; fi',
      '  if [ "${3:-}" = "-f" ]; then printf "%s\\n" "$FAKE_EXISTING_PROJECT"; fi',
      "  exit 0",
      "fi",
      'if [ "$1" = "volume" ] && [ "${2:-}" = "inspect" ]; then',
      '  fmt="${4:-}"; vol="${5:-}"',
      '  if [ "$vol" = "ops_opensquadron-state" ]; then',
      '    if [ ! -d "$FAKE_LEGACY_DIR" ]; then echo "Error: No such volume: $vol" >&2; exit 1; fi',
      '    if [ "$fmt" = "{{.Mountpoint}}" ]; then printf "%s\\n" "$FAKE_LEGACY_DIR"; else printf "%s\\n" "$vol"; fi',
      "    exit 0",
      "  fi",
      '  if [ "$vol" = "opensquadron-server_opensquadron-state" ]; then',
      '    if [ ! -d "$FAKE_NEW_DIR" ]; then echo "Error: No such volume: $vol" >&2; exit 1; fi',
      '    if [ "$fmt" = "{{.Mountpoint}}" ]; then printf "%s\\n" "$FAKE_NEW_DIR"; else printf "%s\\n" "$vol"; fi',
      "    exit 0",
      "  fi",
      '  echo "Error: No such volume: $vol" >&2; exit 1',
      "fi",
      'if [ "$1" = "volume" ] && [ "${2:-}" = "create" ]; then mkdir -p "$FAKE_NEW_DIR"; exit 0; fi',
      'if [ "$1" = "volume" ] && [ "${2:-}" = "rm" ]; then echo "FORBIDDEN_DELETE" >&2; exit 99; fi',
      'if [ "$1" = "run" ]; then',
      "  shift",
      '  entry=""',
      '  data_dir=""',
      '  while [ "$#" -gt 0 ]; do',
      '    case "$1" in',
      '      --entrypoint) entry="$2"; shift 2 ;;',
      '      -v)',
      '        case "$2" in',
      '          ops_opensquadron-state:/data:ro) data_dir="$FAKE_LEGACY_DIR" ;;',
      '          opensquadron-server_opensquadron-state:/data:ro) data_dir="$FAKE_NEW_DIR" ;;',
      "        esac",
      "        shift 2",
      "        ;;",
      '      --rm=*|--network=*|--pull=*|--user) shift ;;',
      '      0:0|node|opensquadron-server:local) shift ;;',
      '      *) break ;;',
      "    esac",
      "  done",
      '  if [ "$entry" = "sh" ]; then',
      '    if [ "${FAKE_COPY_PARTIAL_FAIL:-0}" = "1" ]; then',
      '      cp "$FAKE_LEGACY_DIR/opensquadron.sqlite" "$FAKE_NEW_DIR/.opensquadron-staging/opensquadron.sqlite"',
      '      echo "cp: write error: No space left on device" >&2',
      "      exit 1",
      "    fi",
      '    cp -a "$FAKE_LEGACY_DIR/." "$FAKE_NEW_DIR/.opensquadron-staging/"',
      '    if [ "${FAKE_CORRUPT_DB:-0}" = "1" ]; then',
      `      ${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"),p=process.argv[1];const b=fs.readFileSync(p);b[b.length-1]^=1;fs.writeFileSync(p,b);' "$FAKE_NEW_DIR/.opensquadron-staging/opensquadron.sqlite"`,
      "    fi",
      "    exit 0",
      "  fi",
      '  if [ "$entry" = "node" ]; then',
      '    # Run deploy.sh embedded node code rewriting /from, /to, /data to temp directories.',
      '    shift # -e',
      '    code="$1"; shift',
      '    case "$code" in *"ownership step needs a numeric uid and gid"*) if [ "${FAKE_SKIP_OWNERSHIP:-0}" = "1" ]; then exit 0; fi ;; esac',
      '    rewritten=$(node -e \'const [code, from, to, data] = process.argv.slice(1); console.log(code.replaceAll("/from", from).replaceAll("/to", to).replaceAll("/data", data));\' "$code" "$FAKE_LEGACY_DIR" "$FAKE_NEW_DIR" "${data_dir:-$FAKE_NEW_DIR}")',
      `    exec ${JSON.stringify(process.execPath)} -e "$rewritten" "$@"`,
      "  fi",
      "fi",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fakeDocker, 0o755);

  const config = loadConfig({ PORT: "27461", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://app.opensquadron.com" });
  const runtime = await startServer(config, { socketPath: localSock });
  const { certPath, keyPath } = generateTlsMaterial(dir, "api.opensquadron.com");
  const remoteServer = createHttpsServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, (_req, res) => {
    res.writeHead(302, { Location: "https://opensquadron.cloudflareaccess.com/cdn-cgi/access/login" });
    res.end();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    remoteServer.once("error", rejectListen);
    remoteServer.listen(remoteSock, () => resolveListen());
  });

  const baseEnv = {
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    FAKE_LEGACY_DIR: legacyDir,
    FAKE_NEW_DIR: newDir,
    OPENSQUADRON_LOCAL_SOCKET: localSock,
    OPENSQUADRON_REMOTE_SOCKET: remoteSock,
    OPENSQUADRON_HEALTH_CACERT: certPath,
  };
  const applyArgs = ["--apply", "--no-pull", "--env-file", envFile, "--host", "api.opensquadron.com"];

  try {
    // 1. Run A: copy fails halfway (ENOSPC) after writing 1 of 2 files into .opensquadron-staging.
    writeFileSync(dockerLog, "");
    const runA = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "ops",
      FAKE_COPY_PARTIAL_FAIL: "1",
    });
    assert.notEqual(runA.status, 0);
    assert.match(runA.stdout, /^STATE-MIGRATION refused /m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must not start server after interrupted copy");

    // 2. --check after Run A reports resumable incomplete migration without touching anything or running docker run.
    writeFileSync(dockerLog, "");
    const checkResumable = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
    });
    assert.equal(checkResumable.status, 0);
    assert.match(checkResumable.stdout, /state_migration: copied \(resume_incomplete_migration\)/);
    assert.ok(!readFileSync(dockerLog, "utf8").includes("run "), "--check must never call docker run");

    // 3. If an unexpected foreign file appears in the incomplete volume, BOTH --check and --apply REFUSE and wipe NOTHING!
    const foreignPath = join(newDir, "operator-manual-file.txt");
    writeFileSync(foreignPath, "do-not-delete");
    const checkForeign = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
    });
    assert.equal(checkForeign.status, 0);
    assert.match(checkForeign.stdout, /state_migration: refused \(incomplete_migration_foreign_files\)/);

    writeFileSync(dockerLog, "");
    const applyForeign = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
    });
    assert.notEqual(applyForeign.status, 0);
    assert.match(applyForeign.stdout, /^STATE-MIGRATION refused /m);
    assert.equal(readFileSync(foreignPath, "utf8"), "do-not-delete", "refused migration must never wipe unexpected files");
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"));

    // Remove the foreign test file to verify DB corruption check & clean resume.
    rmSync(foreignPath);

    // 4. DB checksum mismatch (exact same file count & byte size, 1-bit flip in SQLite) -> refuses, writes NO completion marker, does NOT start server!
    writeFileSync(dockerLog, "");
    const applyCorrupt = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
      FAKE_CORRUPT_DB: "1",
    });
    assert.notEqual(applyCorrupt.status, 0);
    assert.match(applyCorrupt.stdout, /^STATE-MIGRATION refused /m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must never start server when DB SHA-256 mismatches");

    // 4b. Without the ownership step (the deployed defect: a 0755 volume root), the verification that precedes the
    // completion marker refuses: no marker, server not started.
    chmodSync(newDir, 0o755);
    writeFileSync(dockerLog, "");
    const applyNoOwnership = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
      FAKE_SKIP_OWNERSHIP: "1",
    });
    assert.notEqual(applyNoOwnership.status, 0);
    assert.match(applyNoOwnership.stdout, /^STATE-MIGRATION refused /m);
    assert.match(applyNoOwnership.stderr, /ownership mismatch before completion marker: root_directory/);
    assert.ok(!existsSync(join(newDir, ".opensquadron-migrated")), "no completion marker without the ownership step");
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must never start server on a volume the server user does not own");

    // 5. Run B: clean resume wipes only migration-written staging, copies fresh, verifies count+bytes+DB SHA-256,
    // writes .opensquadron-migrated, removes .opensquadron-migrating, and starts the server!
    writeFileSync(dockerLog, "");
    const runB = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "",
    });
    assert.equal(runB.status, 0, runB.stdout + runB.stderr);
    assert.match(runB.stdout, new RegExp(`^STATE-MIGRATION copied files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.ok(readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"));
    // Ownership step after the copy and before the marker step; the result follows the rule for the image user.
    const runBLog = readFileSync(dockerLog, "utf8").trim().split("\n");
    const runBCopy = runBLog.findIndex((l) => l.includes("--entrypoint sh"));
    const runBOwn = runBLog.findIndex((l) => l.includes("ownership step needs a numeric uid and gid"));
    const runBMarker = runBLog.findIndex((l) => l.includes("staging mismatch"));
    assert.ok(runBCopy >= 0 && runBOwn > runBCopy && runBMarker > runBOwn, `expected copy -> ownership -> verify+marker: ${runBLog.join(" | ")}`);
    const uid = process.getuid!(), gid = process.getgid!();
    for (const [path, mode] of [[newDir, 0o700], [join(newDir, "opensquadron.sqlite"), 0o600], [join(newDir, "agent-keys"), 0o700]] as const) {
      const st = statSync(path);
      assert.equal(st.mode & 0o777, mode, path);
      assert.equal(st.uid, uid, path);
      assert.equal(st.gid, gid, path);
    }
    assert.equal(statSync(join(newDir, ".opensquadron-migrated")).mode & 0o777, 0o600, "marker stays private to the deploy helpers");
    assert.ok(!existsSync(join(newDir, ".opensquadron-write-probe")), "write probe removed");
    assert.equal(readFileSync(join(newDir, "opensquadron.sqlite"), "utf8"), dbContent);
    assert.equal(readFileSync(join(newDir, "agent-keys", "squad1.json"), "utf8"), keyContent);
    const marker = JSON.parse(readFileSync(join(newDir, ".opensquadron-migrated"), "utf8")) as {
      version: number;
      legacyVolume: string;
      files: number;
      bytes: number;
      dbSha256: string;
    };
    assert.equal(marker.version, 1);
    assert.equal(marker.legacyVolume, "ops_opensquadron-state");
    assert.equal(marker.files, expectedFiles);
    assert.equal(marker.bytes, expectedBytes);
    assert.match(marker.dbSha256, /^[0-9a-f]{64}$/);
    assert.throws(() => readFileSync(join(newDir, ".opensquadron-migrating")), /ENOENT/);

    // 6. Run C: re-running --check and --apply now sees .opensquadron-migrated -> skipped (already_migrated), no re-copy!
    const checkDone = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(checkDone.status, 0);
    assert.match(checkDone.stdout, /state_migration: skipped \(already_migrated\)/);

    writeFileSync(dockerLog, "");
    const runC = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(runC.status, 0, runC.stdout + runC.stderr);
    assert.match(runC.stdout, new RegExp(`^STATE-MIGRATION skipped files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.ok(!readFileSync(dockerLog, "utf8").includes("cp -a "));

    // 7. The host state after the deployed defect: marker present, volume root not private to the server user.
    // --check reports needs_ownership_repair and changes nothing.
    chmodSync(newDir, 0o755);
    writeFileSync(dockerLog, "");
    const checkNeedsRepair = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(checkNeedsRepair.status, 0, checkNeedsRepair.stderr);
    assert.match(checkNeedsRepair.stdout, new RegExp(`^STATE-MIGRATION needs_ownership_repair files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.equal(statSync(newDir).mode & 0o777, 0o755, "--check must not repair");
    assert.ok(!readFileSync(dockerLog, "utf8").includes(":rw"), "--check must never mount a volume writable");

    // 8. --apply repairs it (no copy), verifies owner, mode and the write probe, and starts the server.
    writeFileSync(dockerLog, "");
    const runRepair = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(runRepair.status, 0, runRepair.stdout + runRepair.stderr);
    assert.match(runRepair.stdout, new RegExp(`^STATE-MIGRATION ownership_repaired files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.equal(statSync(newDir).mode & 0o777, 0o700);
    const repairLog = readFileSync(dockerLog, "utf8");
    assert.ok(!repairLog.includes("cp -a "), "repair never copies");
    assert.ok(repairLog.indexOf("repair verification") < repairLog.indexOf(" up -d --remove-orphans"));
    const checkRepaired = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.match(checkRepaired.stdout, /state_migration: skipped \(already_migrated\)/);
  } finally {
    await new Promise<void>((resolveClose) => remoteServer.close(() => resolveClose()));
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh --apply prints the container state, restart count and last 5 redacted log lines when local health fails", async () => {
  const dir = makeTempDir("osq-health-fail-");
  const envFile = join(dir, "server.env");
  const fakeBin = join(dir, "bin");
  const dockerLog = join(dir, "docker.log");
  execFileSync("mkdir", ["-p", fakeBin]);
  writeFileSync(envFile, "SIWS_ORIGIN=https://app.opensquadron.com\n", { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const token = randomBytes(24).toString("base64url");
  // A restart-looping container: inspect reports its state, logs print six lines (one carries a long token).
  writeFileSync(
    join(fakeBin, "docker"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}`,
      'if [ "$1" = "compose" ] && [ "${2:-}" = "version" ]; then echo "Docker Compose version v2.29.0"; exit 0; fi',
      'if [ "$1" = "compose" ]; then exit 0; fi',
      'if [ "$1" = "container" ] && [ "${2:-}" = "inspect" ]; then',
      '  case "${4:-}" in',
      '    *State.Status*) printf "restarting 7 1\\n"; exit 0 ;;',
      '    *compose.project*) printf "opensquadron-server\\n"; exit 0 ;;',
      "  esac",
      "  exit 0",
      "fi",
      'if [ "$1" = "volume" ] && [ "${2:-}" = "inspect" ]; then echo "Error: No such volume: ${5:-}" >&2; exit 1; fi',
      'if [ "$1" = "logs" ]; then',
      '  printf "line-one-dropped\\n"',
      '  printf "(node:1) ExperimentalWarning: SQLite is an experimental feature\\n"',
      `  printf "rpc https://rpc.example.invalid/?api-key=${token}\\n"`,
      '  printf "opensquadron-server: database directory /var/lib/opensquadron is not writable by the current user (uid 1000); give it to that user with mode 0700\\n" >&2',
      '  printf "OpenSquadron server failed to start (class=Error code=ERR_SQLITE_ERROR). Check configuration, database permissions and port allocation.\\n" >&2',
      '  printf "last line\\n"',
      "  exit 0",
      "fi",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(join(fakeBin, "docker"), 0o755);
  try {
    const run = await runAsync(join(OPS_DIR, "deploy.sh"), ["--apply", "--no-pull", "--wait", "1", "--env-file", envFile, "--host", "api.opensquadron.com"], {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      // Nothing listens here: the local health check fails like curl exit 7 against a restart-looping container.
      OPENSQUADRON_LOCAL_SOCKET: join(dir, "nothing-listens.sock"),
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /^STATE-MIGRATION skipped files=0 bytes=0$/m);
    assert.match(run.stdout, /^FAIL local=/m);
    const lines = run.stdout.split("\n");
    const failAt = lines.findIndex((l) => l.startsWith("FAIL local="));
    assert.equal(lines[failAt + 1], "CONTAINER opensquadron-server state=restarting restarts=7 exit_code=1");
    const logLines = lines.filter((l) => l.startsWith("LOG "));
    assert.equal(logLines.length, 5, run.stdout);
    assert.ok(!run.stdout.includes("line-one-dropped"), "only the last 5 log lines");
    assert.ok(logLines.includes("LOG OpenSquadron server failed to start (class=Error code=ERR_SQLITE_ERROR). Check configuration, database permissions and port allocation."));
    assert.ok(logLines.some((l) => l.includes("database directory /var/lib/opensquadron is not writable")));
    assert.ok(logLines.includes("LOG rpc https://rpc.example.invalid/?[redacted]"), run.stdout);
    assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token), "long tokens in container logs are redacted");
    assert.equal(logLines[4], "LOG last line");
    const ops = readFileSync(dockerLog, "utf8");
    assert.ok(ops.includes("logs --tail 5 opensquadron-server"));
    assert.ok(!/\b(stop|rm|restart|kill)\s+opensquadron-server/.test(ops), "diagnostics never change the container");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("entrypoint.sh stops with one line when the database directory is not writable", () => {
  const dir = makeTempDir("osq-entry-ro-");
  const stateDir = join(dir, "state");
  execFileSync("mkdir", ["-p", stateDir]);
  chmodSync(stateDir, 0o500);
  try {
    const run = spawnSync(join(OPS_DIR, "entrypoint.sh"), [process.execPath, "-e", "console.log('server-started')"], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "", DATABASE_PATH: join(stateDir, "opensquadron.sqlite"), SIWS_ORIGIN: "https://app.opensquadron.com" },
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.ok(!run.stdout.includes("server-started"), "the server must not be started");
    const lines = run.stderr.trim().split("\n");
    assert.equal(lines.length, 1, run.stderr);
    assert.match(lines[0]!, new RegExp(`^opensquadron-server: database directory ${stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not writable by the current user \\(uid \\d+\\); give it to that user with mode 0700$`));
    assert.ok(!run.stderr.includes("app.opensquadron.com"), "no environment values");

    chmodSync(stateDir, 0o700);
    const ok = spawnSync(join(OPS_DIR, "entrypoint.sh"), [process.execPath, "-e", "console.log('server-started')"], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "", DATABASE_PATH: join(stateDir, "opensquadron.sqlite") },
      encoding: "utf8",
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), "server-started");
  } finally {
    chmodSync(stateDir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
