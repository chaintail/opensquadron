import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, startServer } from "../src/core/index.ts";

const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(OPS_DIR, "../../..");

function parseYaml(filePath: string): Record<string, unknown> {
  const out = execFileSync(
    "python3",
    [
      "-c",
      "import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding='utf-8'))))",
      filePath,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(out) as Record<string, unknown>;
}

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

test("server.env.example documents every server variable with an empty value and one-line explanation", () => {
  const raw = readFileSync(join(OPS_DIR, "server.env.example"), "utf8");
  const lines = raw.split(/\r?\n/);
  const vars = new Map<string, string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    assert.ok(match, `unexpected line in server.env.example: ${line}`);
    const [, name, value] = match;
    assert.equal(value, "", `${name} must have an empty value in server.env.example`);
    assert.ok(!vars.has(name!), `duplicate variable ${name} in server.env.example`);
    const previous = lines[i - 1] ?? "";
    assert.ok(previous.startsWith("# ") && previous.length > 10, `${name} must have a one-line explanation directly above it`);
    vars.set(name!, previous);
  }

  const requiredVars = [
    "HOST",
    "PORT",
    "DATABASE_PATH",
    "SIWS_ORIGIN",
    "SIWS_CHAIN_ID",
    "SESSION_TTL_MS",
    "SIWS_MAX_AGE_MS",
    "RATE_LIMIT_WINDOW_MS",
    "RATE_LIMIT_MAX",
    "SESSION_RATE_LIMIT_MAX",
    "TRUSTED_PROXY_PEER",
    "RPC_URL",
    "READ_RPC_SECONDARY",
    "HELIUS_RPC_URL",
    "ORBITFLARE_RPC_URL",
    "RPC_TIMEOUT_MS",
    "RPC_PROXY_TIMEOUT_MS",
    "RPC_PROXY_RATE_MAX",
    "RPC_PROXY_SEND_RATE_MAX",
    "READ_VAULT_INDEXES",
    "CMC_API_KEY",
    "CMC_GATE_FILE",
    "COINGECKO_API_KEY",
    "COINGECKO_PLAN",
    "COINGECKO_GATE_FILE",
    "TELEGRAM_BOT_TOKEN",
    "FCM_SERVICE_ACCOUNT_JSON",
    "FCM_SERVICE_ACCOUNT_FILE",
    "WATCHER_POLL_INTERVAL_MS",
    "MCP_ISSUER",
    "MCP_COOKIE_KEYS",
    "MCP_TRUST_PROXY",
    "AGENT_KEYS_DIR",
    "AGENT_BRIEFINGS_DIR",
    "AGENT_BRIEFING_INTERVAL_MS",
    "AGENT_KEY_SECRET",
    "AGENT_SQUADRONS",
    "OPENSQUADRON_LLM_PROVIDER",
    "OPENSQUADRON_LLM_MODEL",
    "OPENSQUADRON_LLM_API_KEY",
    "OPENSQUADRON_LLM_BASE_URL",
    "OPENSQUADRON_LLM_TIMEOUT_MS",
    "OPENSQUADRON_CODEX_COMMAND",
  ];
  for (const name of requiredVars) {
    assert.ok(vars.has(name), `server.env.example is missing ${name}`);
  }
});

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

  try {
    const checkOk = spawnSync(
      join(OPS_DIR, "deploy.sh"),
      ["--check", "--env-file", envFile, "--access-env", accessEnvFile, "--doh", "https://1.1.1.1/dns-query"],
      { encoding: "utf8" },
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
    assert.match(checkOk.stdout, /tunnel_id:\s+00000000-0000-0000-0000-000000000000/);
    assert.ok(!checkOk.stdout.includes(dummyVal), "deploy.sh --check must never print values from server.env");
    assert.ok(!checkOk.stdout.includes(accessId), "deploy.sh --check must never print CF_ACCESS_CLIENT_ID");
    assert.ok(!checkOk.stdout.includes(accessSecret), "deploy.sh --check must never print CF_ACCESS_CLIENT_SECRET");

    const checkNoAccess = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    assert.equal(checkNoAccess.status, 0);
    assert.match(checkNoAccess.stdout, /protected, not checked/);
    assert.match(checkNoAccess.stdout, /--allow-access-redirect/);

    chmodSync(envFile, 0o644);
    const checkPerm = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], { encoding: "utf8" });
    assert.equal(checkPerm.status, 0);
    assert.match(checkPerm.stdout, /status: mode_644_expected_600/);

    chmodSync(accessEnvFile, 0o644);
    const checkAccessPerm = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile, "--access-env", accessEnvFile], { encoding: "utf8" });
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

test("compose, Caddy snippet, tunnel ingress, Dockerfile and deploy workflow meet SRV-06 constraints", () => {
  const t0 = JSON.parse(readFileSync(join(REPO_ROOT, "proof/gates/t0.json"), "utf8")) as {
    hostname: string;
    tunnel: { id: string };
  };
  const owner = JSON.parse(readFileSync(join(REPO_ROOT, "docs/decisions/owner.json"), "utf8")) as {
    decisions: Array<{ key: string; answer?: { api?: string; host?: string; mcp?: string } }>;
  };
  const domain = owner.decisions.find((d) => d.key === "domain")?.answer;
  assert.equal(domain?.api, "api.opensquadron.com");
  assert.equal(t0.hostname, "sq-api.claude.do");

  // compose.yml
  const compose = parseYaml(join(OPS_DIR, "compose.yml")) as {
    name?: string;
    services: {
      server: {
        container_name: string;
        ports: string[];
        env_file: string[];
        read_only: boolean;
        init: boolean;
        cap_drop: string[];
        security_opt: string[];
        build: { context: string; dockerfile: string };
      };
    };
  };
  assert.equal(compose.name, "opensquadron-server");
  const svc = compose.services.server;
  assert.equal(svc.container_name, "opensquadron-server");
  assert.equal(svc.build.context, "../../..");
  assert.equal(svc.build.dockerfile, "apps/server/ops/Dockerfile");
  assert.equal(svc.ports.length, 1);
  assert.match(svc.ports[0]!, /^127\.0\.0\.1:.*:27461$/);
  assert.ok(svc.env_file.some((e) => e.includes("/home/claude/.config/opensquadron/server.env")));
  assert.equal(svc.read_only, true);
  assert.equal(svc.init, true);
  assert.deepEqual(svc.cap_drop, ["ALL"]);
  assert.ok(svc.security_opt.includes("no-new-privileges:true"));

  // cloudflared-ingress.example.yml
  const tunnelDoc = parseYaml(join(OPS_DIR, "cloudflared-ingress.example.yml")) as {
    tunnel: string;
    ingress: Array<{ hostname?: string; service: string }>;
  };
  assert.equal(tunnelDoc.tunnel, t0.tunnel.id);
  const byHost = new Map(tunnelDoc.ingress.filter((r) => r.hostname).map((r) => [r.hostname!, r.service]));
  assert.equal(byHost.get(domain!.api!), "http://127.0.0.1:27461");
  assert.equal(byHost.get(t0.hostname), "http://127.0.0.1:27461");
  const lastRule = tunnelDoc.ingress[tunnelDoc.ingress.length - 1];
  assert.equal(lastRule?.hostname, undefined);
  assert.equal(lastRule?.service, "http_status:404");

  // Caddyfile.snippet
  const caddy = readFileSync(join(OPS_DIR, "Caddyfile.snippet"), "utf8");
  assert.match(caddy, /api\.opensquadron\.com,\s*sq-api\.claude\.do\s*\{/);
  assert.match(caddy, /reverse_proxy\s+127\.0\.0\.1:27461/);
  assert.match(caddy, /health_uri\s+\/v1\/health/);

  // Dockerfile
  const dockerfile = readFileSync(join(OPS_DIR, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS deps$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /proof\/gates\//);

  // .github/workflows/server-deploy.yml
  const wfPath = join(REPO_ROOT, ".github/workflows/server-deploy.yml");
  const wfRaw = readFileSync(wfPath, "utf8");
  const wf = parseYaml(wfPath) as {
    on?: Record<string, unknown>;
    true?: Record<string, unknown>;
    jobs: Record<string, { "runs-on": unknown; steps: Array<{ run?: string; uses?: string }> }>;
  };
  const triggers = wf.on ?? wf.true;
  assert.ok(triggers && typeof triggers === "object");
  assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"]);
  assert.ok(!/\bsecrets\./.test(wfRaw), "server-deploy.yml must use no secret");
  assert.ok(!/\brm\s+[^\n;#]*(?:\$|`)/.test(wfRaw), "server-deploy.yml must not run rm with a shell variable or substitution");

  const jobs = Object.values(wf.jobs);
  assert.ok(jobs.length >= 1);
  for (const job of jobs) {
    assert.deepEqual(job["runs-on"], ["self-hosted", "linux", "x64", "opensquadron-ci"]);
  }
  const allRuns = jobs.flatMap((j) => j.steps.map((s) => s.run ?? "")).join("\n");
  assert.match(allRuns, /npm -w @opensquadron\/server test/);
  assert.match(allRuns, /docker build[\s\S]*apps\/server\/ops\/Dockerfile/);
});

test("deploy.sh state volume migration covers copied, skipped, resumable and refused cases in --check and --apply with stubbed docker", async () => {
  const dir = makeTempDir("osq-migrate-");
  const envFile = join(dir, "server.env");
  const fakeBin = join(dir, "bin");
  const dockerLog = join(dir, "docker.log");
  const legacyDir = join(dir, "vol-legacy");
  const newDir = join(dir, "vol-new");
  const migratedDir = join(dir, "vol-migrated");
  const localSock = join(dir, "local.sock");
  const remoteSock = join(dir, "remote.sock");

  execFileSync("mkdir", ["-p", fakeBin, join(legacyDir, "agent-keys"), newDir, join(migratedDir, "agent-keys")]);
  writeFileSync(envFile, "SIWS_ORIGIN=https://app.opensquadron.com\n", { mode: 0o600 });
  chmodSync(envFile, 0o600);
  writeFileSync(join(legacyDir, "opensquadron.sqlite"), "sqlite-bytes-1234567890", { mode: 0o600 });
  writeFileSync(join(legacyDir, "agent-keys", "squad.json"), "{\"sealed\":true}", { mode: 0o600 });
  writeFileSync(join(migratedDir, "opensquadron.sqlite"), "sqlite-bytes-1234567890", { mode: 0o600 });
  writeFileSync(join(migratedDir, "agent-keys", "squad.json"), "{\"sealed\":true}", { mode: 0o600 });
  writeFileSync(
    join(migratedDir, ".opensquadron-migrated"),
    JSON.stringify({ version: 1, legacyVolume: "ops_opensquadron-state", files: 2, bytes: 38, dbSha256: "0".repeat(64) }) + "\n",
    { mode: 0o600 },
  );
  const expectedFiles = 2;
  const expectedBytes = Buffer.byteLength("sqlite-bytes-1234567890") + Buffer.byteLength("{\"sealed\":true}");

  // Stubbed docker binary driven by FAKE_* env vars; never touches the host docker daemon.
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
      '    if [ "${FAKE_LEGACY_EXISTS:-0}" != "1" ]; then echo "Error: No such volume: $vol" >&2; exit 1; fi',
      '    if [ "$fmt" = "{{.Mountpoint}}" ]; then printf "%s\\n" "${FAKE_LEGACY_MP:-}"; else printf "%s\\n" "$vol"; fi',
      "    exit 0",
      "  fi",
      '  if [ "$vol" = "opensquadron-server_opensquadron-state" ]; then',
      '    if [ "${FAKE_NEW_EXISTS:-0}" != "1" ]; then echo "Error: No such volume: $vol" >&2; exit 1; fi',
      '    if [ "$fmt" = "{{.Mountpoint}}" ]; then printf "%s\\n" "${FAKE_NEW_MP:-}"; else printf "%s\\n" "$vol"; fi',
      "    exit 0",
      "  fi",
      '  echo "Error: No such volume: $vol" >&2; exit 1',
      "fi",
      'if [ "$1" = "volume" ] && [ "${2:-}" = "create" ]; then exit 0; fi',
      'if [ "$1" = "volume" ] && [ "${2:-}" = "rm" ]; then echo "FORBIDDEN_DELETE" >&2; exit 99; fi',
      'if [ "$1" = "system" ] && [ "${2:-}" = "df" ]; then',
      '  printf "%s\\n" "${FAKE_DF_OUT:-}"',
      "  exit 0",
      "fi",
      'if [ "$1" = "run" ]; then',
      '  case "$*" in',
      '    *"cp -a /from/. /to/.opensquadron-staging/"*)',
      '      if [ "${FAKE_COPY_FAIL:-0}" = "1" ]; then exit 1; fi',
      "      exit 0",
      "      ;;",
      '    *"destination already contains completion marker"*)',
      '      if [ "${FAKE_PREPARE_FAIL:-0}" = "1" ]; then exit 1; fi',
      "      exit 0",
      "      ;;",
      '    *"staging mismatch"*)',
      '      if [ "${FAKE_VERIFY_FAIL:-0}" = "1" ]; then exit 1; fi',
      '      printf "%s\\n" "${FAKE_FINAL_STATS:-0 0 none}"',
      "      exit 0",
      "      ;;",
      '    *"ops_opensquadron-state:/data:ro"*)',
      '      printf "%s\\n" "${FAKE_SRC_STATS:-0 0 none empty}"',
      "      exit 0",
      "      ;;",
      '    *"opensquadron-server_opensquadron-state:/data:ro"*)',
      '      printf "%s\\n" "${FAKE_DST_BEFORE_STATS:-0 0 none empty}"',
      "      exit 0",
      "      ;;",
      "  esac",
      "  exit 0",
      "fi",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fakeDocker, 0o755);

  const baseEnv = { PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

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

  try {
    // ---- --check read-only decision cases (never calls docker run) ----

    // Case 1: no legacy volume -> skipped
    writeFileSync(dockerLog, "");
    const checkNoLegacy = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "0",
      FAKE_NEW_EXISTS: "0",
    });
    assert.equal(checkNoLegacy.status, 0, checkNoLegacy.stderr);
    assert.match(checkNoLegacy.stdout, /^STATE-MIGRATION skipped files=0 bytes=0$/m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes("run "), "--check must never start any container");

    // Case 2: legacy exists, new absent -> copied (with exact read-only counts)
    writeFileSync(dockerLog, "");
    const checkCopyNew = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "0",
      FAKE_EXISTING_PROJECT: "ops",
    });
    assert.equal(checkCopyNew.status, 0, checkCopyNew.stderr);
    assert.match(checkCopyNew.stdout, new RegExp(`^STATE-MIGRATION copied files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.ok(!readFileSync(dockerLog, "utf8").includes("run "), "--check must never start any container");

    // Case 3: legacy exists, new exists and is empty -> copied
    const checkCopyEmpty = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "1",
      FAKE_NEW_MP: newDir,
      FAKE_EXISTING_PROJECT: "ops",
    });
    assert.equal(checkCopyEmpty.status, 0);
    assert.match(checkCopyEmpty.stdout, new RegExp(`^STATE-MIGRATION copied files=${expectedFiles} bytes=${expectedBytes}$`, "m"));

    // Case 4: legacy exists, new exists WITH .opensquadron-migrated marker, container under opensquadron-server -> skipped
    const checkAlready = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "1",
      FAKE_NEW_MP: migratedDir,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(checkAlready.status, 0);
    assert.match(checkAlready.stdout, /state_migration: skipped \(already_migrated\)/);
    assert.match(checkAlready.stdout, new RegExp(`^STATE-MIGRATION skipped files=${expectedFiles} bytes=${expectedBytes}$`, "m"));

    // Case 5: legacy exists, new exists and non-empty without marker, active container STILL under ops -> refused
    const checkRefused = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "1",
      FAKE_NEW_MP: legacyDir,
      FAKE_EXISTING_PROJECT: "ops",
    });
    assert.equal(checkRefused.status, 0);
    assert.match(checkRefused.stdout, new RegExp(`^STATE-MIGRATION refused files=${expectedFiles} bytes=${expectedBytes}$`, "m"));

    // Case 5b (AG-22): legacy exists, new exists and non-empty WITHOUT completion or migrating marker, NO container -> refused
    const checkUnmarked = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "1",
      FAKE_NEW_MP: legacyDir,
      FAKE_EXISTING_PROJECT: "",
    });
    assert.equal(checkUnmarked.status, 0);
    assert.match(checkUnmarked.stdout, /state_migration: refused \(incomplete_migration_no_marker\)/);
    assert.match(checkUnmarked.stdout, new RegExp(`^STATE-MIGRATION refused files=${expectedFiles} bytes=${expectedBytes}$`, "m"));

    // ---- --apply execution cases ----
    const applyArgs = ["--apply", "--no-pull", "--env-file", envFile, "--host", "api.opensquadron.com"];
    const applyBaseEnv = {
      ...baseEnv,
      OPENSQUADRON_LOCAL_SOCKET: localSock,
      OPENSQUADRON_REMOTE_SOCKET: remoteSock,
      OPENSQUADRON_HEALTH_CACERT: certPath,
    };

    // Case 6: legacy exists, new absent -> stops old container, copies into staging with --user 0:0 and :ro legacy mount,
    // verifies files+bytes+dbSha256, prints copied, never deletes legacy.
    writeFileSync(dockerLog, "");
    const dbHash = "a".repeat(64);
    const applyCopied = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "0",
      FAKE_EXISTING_PROJECT: "ops",
      FAKE_SRC_STATS: `3 4096 ${dbHash} unmarked`,
      FAKE_FINAL_STATS: `3 4096 ${dbHash}`,
    });
    assert.equal(applyCopied.status, 0, applyCopied.stdout + applyCopied.stderr);
    assert.match(applyCopied.stdout, /^STATE-MIGRATION copied files=3 bytes=4096$/m);
    const copiedLog = readFileSync(dockerLog, "utf8").trim().split("\n");
    const stopPos = copiedLog.findIndex((l) => l === "stop opensquadron-server");
    const copyPos = copiedLog.findIndex((l) => l.includes("cp -a /from/. /to/.opensquadron-staging/"));
    const upPos = copiedLog.findIndex((l) => l.includes(" up -d --remove-orphans"));
    assert.ok(stopPos >= 0 && copyPos > stopPos && upPos > copyPos, `expected stop -> copy -> up order: ${copiedLog.join(" | ")}`);
    assert.ok(copiedLog[copyPos]!.includes("--user 0:0"), "copy container must run as uid 0 to preserve owner and modes");
    assert.ok(copiedLog[copyPos]!.includes("ops_opensquadron-state:/from:ro"), "legacy volume must be mounted read-only");
    assert.ok(!copiedLog.some((l) => l.includes("volume rm")), "legacy volume must never be deleted");

    // Case 7: legacy exists, new exists and is empty -> copies and verifies match.
    writeFileSync(dockerLog, "");
    const applyFromEmpty = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "ops",
      FAKE_SRC_STATS: `4 8192 ${dbHash} unmarked`,
      FAKE_DST_BEFORE_STATS: "0 0 none empty",
      FAKE_FINAL_STATS: `4 8192 ${dbHash}`,
    });
    assert.equal(applyFromEmpty.status, 0, applyFromEmpty.stdout + applyFromEmpty.stderr);
    assert.match(applyFromEmpty.stdout, /^STATE-MIGRATION copied files=4 bytes=8192$/m);

    // Case 8: file/byte/checksum verification mismatch -> prints refused, exits non-zero, does NOT start new container.
    writeFileSync(dockerLog, "");
    const applyMismatch = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "0",
      FAKE_EXISTING_PROJECT: "ops",
      FAKE_SRC_STATS: `3 4096 ${dbHash} unmarked`,
      FAKE_FINAL_STATS: `3 4096 ${"b".repeat(64)}`,
    });
    assert.notEqual(applyMismatch.status, 0);
    assert.match(applyMismatch.stdout, /^STATE-MIGRATION refused files=3 bytes=4096$/m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must not start new container after db checksum mismatch");

    // Case 9: active ops container with already non-empty new volume -> refused, exits non-zero, does NOT stop or start container.
    writeFileSync(dockerLog, "");
    const applyConflict = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "ops",
      FAKE_DST_BEFORE_STATS: `2 512 ${dbHash} migrated`,
    });
    assert.notEqual(applyConflict.status, 0);
    assert.match(applyConflict.stdout, /^STATE-MIGRATION refused files=2 bytes=512$/m);
    const conflictLog = readFileSync(dockerLog, "utf8");
    assert.ok(!conflictLog.includes("stop opensquadron-server"));
    assert.ok(!conflictLog.includes(" up -d --remove-orphans"));

    // Case 10: already migrated (valid .opensquadron-migrated marker, container under opensquadron-server) -> skipped, continues to compose up.
    writeFileSync(dockerLog, "");
    const applySkipped = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "opensquadron-server",
      FAKE_DST_BEFORE_STATS: `3 4096 ${dbHash} migrated`,
    });
    assert.equal(applySkipped.status, 0, applySkipped.stdout + applySkipped.stderr);
    assert.match(applySkipped.stdout, /^STATE-MIGRATION skipped files=3 bytes=4096$/m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes("cp -a /from/. /to/"));

    // Case 11 (AG-22 exact proof): non-empty partial volume WITHOUT completion or migrating marker, no container -> refused, never starts server!
    writeFileSync(dockerLog, "");
    const applyPartialUnmarked = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "",
      FAKE_SRC_STATS: `5 9000000 ${dbHash} unmarked`,
      FAKE_DST_BEFORE_STATS: "2 4096",
    });
    assert.notEqual(applyPartialUnmarked.status, 0);
    assert.match(applyPartialUnmarked.stdout, /^STATE-MIGRATION refused files=2 bytes=4096$/m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must never start server on an unmarked partial volume");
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
      '      --rm=*|--user) shift ;;',
      '      0:0|opensquadron-server:local) shift ;;',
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
  } finally {
    await new Promise<void>((resolveClose) => remoteServer.close(() => resolveClose()));
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
