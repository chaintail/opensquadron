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
  // The complete volume follows the ownership rule for the stub image user (this test's own uid and gid).
  chmodSync(migratedDir, 0o700);
  chmodSync(join(migratedDir, "agent-keys"), 0o700);
  const ownerIds = `${process.getuid!()}:${process.getgid!()}`;
  // Same content and marker, but the root directory is not private (as a root-owned 0755 volume root is not).
  const wrongOwnerDir = join(dir, "vol-wrong-owner");
  execFileSync("cp", ["-a", migratedDir, wrongOwnerDir]);
  chmodSync(wrongOwnerDir, 0o755);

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
      '    *"--user node --entrypoint node"*)',
      '      printf "%s %s\\n" "$(id -u)" "$(id -g)"',
      "      exit 0",
      "      ;;",
      '    *"ownership step needs a numeric uid and gid"*)',
      '      if [ "${FAKE_OWNERSHIP_FAIL:-0}" = "1" ]; then exit 1; fi',
      "      exit 0",
      "      ;;",
      '    *"repair verification"*)',
      '      if [ "${FAKE_REPAIR_VERIFY_FAIL:-0}" = "1" ]; then exit 1; fi',
      '      printf "%s\\n" "${FAKE_REPAIR_STATS:-0 0 none}"',
      "      exit 0",
      "      ;;",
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
    // The ownership step runs after the copy and before the step that verifies and writes .opensquadron-migrated.
    const ownPos = copiedLog.findIndex((l) => l.includes("ownership step needs a numeric uid and gid"));
    const markerPos = copiedLog.findIndex((l) => l.includes("staging mismatch") && l.includes(".opensquadron-migrated"));
    assert.ok(ownPos > copyPos && markerPos > ownPos && upPos > markerPos, `expected copy -> ownership -> verify+marker -> up: ${copiedLog.join(" | ")}`);
    assert.ok(copiedLog[ownPos]!.includes("--user 0:0") && copiedLog[ownPos]!.includes("--network=none"));
    const idQuery = copiedLog.findIndex((l) => l.includes("--user node --entrypoint node"));
    assert.ok(idQuery >= 0 && idQuery < ownPos, "uid and gid come from the image's node user before the ownership step");
    assert.ok(copiedLog[ownPos]!.endsWith(` ${process.getuid!()} ${process.getgid!()}`), "ownership step uses the image user's uid and gid");
    assert.ok(copiedLog[markerPos]!.includes("ownership mismatch before completion marker"), "the marker step verifies ownership");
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
      FAKE_DST_BEFORE_STATS: `3 4096 ${dbHash} migrated ${ownerIds}:1`,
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

    // Case 12: --check on a complete volume (valid marker) whose root does not follow the ownership rule ->
    // needs_ownership_repair, and nothing is changed: no container mounts anything writable.
    writeFileSync(dockerLog, "");
    const checkRepair = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_LEGACY_MP: legacyDir,
      FAKE_NEW_EXISTS: "1",
      FAKE_NEW_MP: wrongOwnerDir,
      FAKE_EXISTING_PROJECT: "opensquadron-server",
    });
    assert.equal(checkRepair.status, 0, checkRepair.stderr);
    assert.match(checkRepair.stdout, /state_migration: needs_ownership_repair \(migrated_volume_wrong_ownership\)/);
    assert.match(checkRepair.stdout, new RegExp(`^STATE-MIGRATION needs_ownership_repair files=${expectedFiles} bytes=${expectedBytes}$`, "m"));
    assert.equal(statSync(wrongOwnerDir).mode & 0o777, 0o755, "--check must not repair anything");
    assert.ok(!readFileSync(dockerLog, "utf8").includes(":rw"), "--check must never mount a volume writable");

    // Case 12b: the same complete volume owned by a uid other than the image's node user -> needs_ownership_repair.
    const checkForeignOwner = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "opensquadron-server",
      FAKE_DST_BEFORE_STATS: `2 38 ${dbHash} migrated 0:0:1`,
    });
    assert.equal(checkForeignOwner.status, 0, checkForeignOwner.stderr);
    assert.match(checkForeignOwner.stdout, /^STATE-MIGRATION needs_ownership_repair files=2 bytes=38$/m);

    // Case 12c: a complete volume that follows the rule for the image user -> skipped (already_migrated).
    const checkOwned = await runAsync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], {
      ...baseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "opensquadron-server",
      FAKE_DST_BEFORE_STATS: `2 38 ${dbHash} migrated ${ownerIds}:1`,
    });
    assert.equal(checkOwned.status, 0, checkOwned.stderr);
    assert.match(checkOwned.stdout, /state_migration: skipped \(already_migrated\)/);

    // Case 13: --apply on that state repairs ownership, verifies it, prints ownership_repaired, then starts.
    writeFileSync(dockerLog, "");
    const applyRepair = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "opensquadron-server",
      FAKE_DST_BEFORE_STATS: `3 4096 ${dbHash} migrated ${ownerIds}:0`,
      FAKE_REPAIR_STATS: `3 4096 ${dbHash}`,
    });
    assert.equal(applyRepair.status, 0, applyRepair.stdout + applyRepair.stderr);
    assert.match(applyRepair.stdout, /^STATE-MIGRATION ownership_repaired files=3 bytes=4096$/m);
    const repairLog = readFileSync(dockerLog, "utf8").trim().split("\n");
    const repairOwn = repairLog.findIndex((l) => l.includes("ownership step needs a numeric uid and gid"));
    const repairVerify = repairLog.findIndex((l) => l.includes("repair verification"));
    const repairUp = repairLog.findIndex((l) => l.includes(" up -d --remove-orphans"));
    assert.ok(repairOwn >= 0 && repairVerify > repairOwn && repairUp > repairVerify, `expected ownership -> verify -> up: ${repairLog.join(" | ")}`);
    assert.ok(!repairLog.some((l) => l.includes("cp -a ")), "repair never copies");

    // Case 14: repair verification fails -> refused, server not started.
    writeFileSync(dockerLog, "");
    const applyRepairFail = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "1",
      FAKE_EXISTING_PROJECT: "opensquadron-server",
      FAKE_DST_BEFORE_STATS: `3 4096 ${dbHash} migrated ${ownerIds}:0`,
      FAKE_REPAIR_VERIFY_FAIL: "1",
    });
    assert.notEqual(applyRepairFail.status, 0);
    assert.match(applyRepairFail.stdout, /^STATE-MIGRATION refused files=3 bytes=4096$/m);
    assert.ok(!readFileSync(dockerLog, "utf8").includes(" up -d --remove-orphans"), "must never start server on unverified ownership");

    // Case 15: ownership step fails during a copy -> refused before the marker step, server not started.
    writeFileSync(dockerLog, "");
    const applyOwnFail = await runAsync(join(OPS_DIR, "deploy.sh"), applyArgs, {
      ...applyBaseEnv,
      FAKE_LEGACY_EXISTS: "1",
      FAKE_NEW_EXISTS: "0",
      FAKE_EXISTING_PROJECT: "",
      FAKE_SRC_STATS: `3 4096 ${dbHash} unmarked`,
      FAKE_FINAL_STATS: `3 4096 ${dbHash}`,
      FAKE_OWNERSHIP_FAIL: "1",
    });
    assert.notEqual(applyOwnFail.status, 0);
    assert.match(applyOwnFail.stdout, /^STATE-MIGRATION refused files=0 bytes=0$/m);
    const ownFailLog = readFileSync(dockerLog, "utf8");
    assert.ok(!ownFailLog.includes("staging mismatch"), "the marker step must not run after a failed ownership step");
    assert.ok(!ownFailLog.includes(" up -d --remove-orphans"));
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
