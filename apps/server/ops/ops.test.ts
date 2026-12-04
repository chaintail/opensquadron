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
    "TELEGRAM_BOT_TOKEN",
    "FCM_SERVICE_ACCOUNT_JSON",
    "WATCHER_POLL_INTERVAL_MS",
    "AGENT_KEYS_DIR",
    "AGENT_KEY_SECRET",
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
      "console.log(JSON.stringify({ host: cfg.host, port: cfg.port, origin: cfg.siwsOrigin, rpc: cfg.rpcUrl, gate: process.env.CMC_GATE_FILE, umask: process.umask() }));",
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
    };
    assert.equal(out.host, "127.0.0.1");
    assert.equal(out.port, 27461);
    assert.equal(out.origin, "https://app.opensquadron.com");
    assert.equal(out.rpc, "https://api.mainnet-beta.solana.com");
    assert.equal(out.gate, `$(touch ${markerFile})`);
    assert.equal(out.umask, 0o077);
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
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://app.opensquadron.com",
  });
  const runtime = await startServer(config, { socketPath: localSock });

  const { certPath, keyPath } = generateTlsMaterial(dir, "api.opensquadron.com");
  const expectedId = randomBytes(8).toString("hex");
  const expectedSecret = randomBytes(12).toString("hex");
  let remoteMode: "require-access" | "redirect" | "html" = "require-access";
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

    // 5. Cloudflare Access 302 redirect -> one-line FAIL (redirects not followed).
    remoteMode = "redirect";
    const redirectFail = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://api.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectFail.status, 1);
    assert.match(redirectFail.stdout.trim(), /^FAIL local=200 https:\/\/api\.opensquadron\.com\/v1\/health=302_access_or_auth$/);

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

test("deploy.sh --check reports plan read-only without exposing env values", () => {
  const dir = makeTempDir("osq-deploy-");
  const envFile = join(dir, "server.env");
  const dummyVal = randomBytes(12).toString("hex");
  writeFileSync(envFile, `SIWS_ORIGIN=https://app.opensquadron.com\nHELIUS_RPC_URL=https://rpc.example.invalid/${dummyVal}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);

  try {
    const checkOk = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], { encoding: "utf8" });
    assert.equal(checkOk.status, 0, `deploy.sh --check failed: ${checkOk.stderr}`);
    assert.match(checkOk.stdout, /listen_local:\s+127\.0\.0\.1:27461/);
    assert.match(checkOk.stdout, /env_file:.*status: ok/);
    assert.match(checkOk.stdout, /api_host:\s+api\.opensquadron\.com/);
    assert.match(checkOk.stdout, /legacy_host:\s+sq-api\.claude\.do/);
    assert.match(checkOk.stdout, /tunnel_id:\s+00000000-0000-0000-0000-000000000000/);
    assert.ok(!checkOk.stdout.includes(dummyVal), "deploy.sh --check must never print values from server.env");

    chmodSync(envFile, 0o644);
    const checkPerm = spawnSync(join(OPS_DIR, "deploy.sh"), ["--check", "--env-file", envFile], { encoding: "utf8" });
    assert.equal(checkPerm.status, 0);
    assert.match(checkPerm.stdout, /status: mode_644_expected_600/);

    const noArgs = spawnSync(join(OPS_DIR, "deploy.sh"), [], { encoding: "utf8" });
    assert.equal(noArgs.status, 2);
  } finally {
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
    services: {
      server: {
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
  const svc = compose.services.server;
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
