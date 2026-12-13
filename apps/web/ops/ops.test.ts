import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultSettings, endpointPair, readEndpoint, SECONDARY_PUBLIC_RPC } from "../src/app/settings.ts";
import { readLinks } from "../src/features/landing/links.ts";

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

function parseHeadersFile(raw: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = new Map<string, string>();
      sections.set(line.trim(), current);
      continue;
    }
    const idx = line.indexOf(":");
    assert.ok(current && idx > 0, `unexpected header line: ${line}`);
    current.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return sections;
}

test("same-origin VITE_SERVER_URL produces a valid signing RPC pair and empty landing links omit optional buttons", () => {
  const s = defaultSettings({ serverUrl: "https://app.opensquadron.com" });
  assert.equal(s.serverUrl, "https://app.opensquadron.com");
  assert.equal(readEndpoint(s), "https://app.opensquadron.com/v1/rpc");
  const pair = endpointPair(s);
  assert.ok(pair.ok);
  assert.deepEqual(pair.pair, ["https://app.opensquadron.com/v1/rpc", SECONDARY_PUBLIC_RPC["mainnet-beta"]]);

  assert.deepEqual(readLinks({ VITE_LANDING_SQUADRON: "", VITE_REPO_URL: "", VITE_APK_URL: "" }), {});
});

test("Caddyfile matches apps/web/public/_headers and enforces loopback-only proxy and cache rules", () => {
  const headersRaw = readFileSync(join(REPO_ROOT, "apps/web/public/_headers"), "utf8");
  const sections = parseHeadersFile(headersRaw);
  const caddy = readFileSync(join(OPS_DIR, "Caddyfile"), "utf8");

  // Loopback-only, no admin API, no auto HTTPS, compression enabled.
  assert.match(caddy, /^\s*admin\s+off$/m);
  assert.match(caddy, /^\s*auto_https\s+off$/m);
  assert.match(caddy, /^http:\/\/:27462\s*\{/m);
  assert.match(caddy, /^\s*bind\s+127\.0\.0\.1$/m);
  assert.doesNotMatch(caddy, /0\.0\.0\.0|\[::\]/);
  assert.match(caddy, /^\s*encode\s+zstd\s+gzip$/m);
  assert.match(caddy, /^\s*-Server$/m);

  // Every security header from apps/web/public/_headers is preserved verbatim.
  const globalHeaders = sections.get("/*");
  assert.ok(globalHeaders && globalHeaders.size >= 5);
  for (const [name, value] of globalHeaders) {
    assert.ok(
      caddy.includes(`${name} "${value}"`),
      `Caddyfile is missing verbatim header from _headers: ${name}: ${value}`,
    );
  }

  // Asset immutable caching and well-known assetlinks headers match _headers.
  const assetCache = sections.get("/assets/*")?.get("Cache-Control");
  assert.ok(assetCache && assetCache.includes("immutable"));
  assert.ok(caddy.includes(`Cache-Control "${assetCache}"`));
  for (const [name, value] of sections.get("/.well-known/assetlinks.json") ?? []) {
    assert.ok(
      caddy.includes(`${name} "${value}"`),
      `Caddyfile is missing assetlinks header: ${name}: ${value}`,
    );
  }

  // Health endpoint, unbuffered API proxy, no-cache index/SPA fallback, 404 for missing non-app files.
  assert.match(caddy, /handle\s+\/healthz\s*\{[\s\S]*?respond\s+"ok"\s+200/);
  assert.match(caddy, /@api\s+path\s+\/v1\s+\/v1\/\*/);
  assert.match(caddy, /@api path \/v1 \/v1\/\* \/mcp \/oauth\/register \/oauth\/authorize \/oauth\/token \/oauth\/revoke \/oauth\/assets\/login\.js$/m);
  assert.match(caddy, /@metadata path \/\.well-known\/oauth-protected-resource \/\.well-known\/oauth-authorization-server$/m);
  assert.match(caddy, /@prefixed path \/api\/v1 \/api\/v1\/\*\s+handle @prefixed \{\s+uri strip_prefix \/api\s+import local_api/);
  assert.match(caddy, /header_up X-Forwarded-Proto https\s+header_up X-Forwarded-Host app\.opensquadron\.com/);
  assert.match(caddy, /reverse_proxy\s+127\.0\.0\.1:27461\s*\{[\s\S]*?flush_interval\s+-1/);
  assert.match(caddy, /@index\s+path\s+\/\s+\/index\.html[\s\S]*?header\s+@index\s+Cache-Control\s+"no-cache"/);
  assert.match(caddy, /rewrite\s+\*\s+\/index\.html[\s\S]*?header\s+Cache-Control\s+"no-cache"/);
  assert.match(caddy, /handle\s+\/assets\/\*[\s\S]*?respond\s+404/);
  assert.match(caddy, /handle\s+@non_app_file\s*\{\s*respond\s+404\s*\}/);
});

test("compose.yml, Dockerfile, dockerignore and tunnel ingress meet WEB-DEPLOY constraints", () => {
  const t0 = JSON.parse(readFileSync(join(REPO_ROOT, "proof/gates/t0.json"), "utf8")) as {
    tunnel: { id: string };
  };
  const owner = JSON.parse(readFileSync(join(REPO_ROOT, "docs/decisions/owner.json"), "utf8")) as {
    decisions: Array<{ key: string; answer?: { host?: string } }>;
  };
  const appHost = owner.decisions.find((d) => d.key === "domain")?.answer?.host;
  assert.equal(appHost, "app.opensquadron.com");

  const compose = parseYaml(join(OPS_DIR, "compose.yml")) as {
    name: string;
    services: {
      web: {
        container_name: string;
        image: string;
        network_mode: string;
        restart: string;
        read_only: boolean;
        init: boolean;
        cap_drop: string[];
        security_opt: string[];
        tmpfs: string[];
        build: { context: string; dockerfile: string; args: Record<string, string> };
        healthcheck: { test: string[] };
      };
    };
  };
  assert.equal(compose.name, "opensquadron-web");
  const svc = compose.services.web;
  assert.equal(svc.container_name, "opensquadron-web");
  assert.equal(svc.image, "opensquadron-web:local");
  assert.equal(svc.network_mode, "host");
  assert.equal(svc.restart, "unless-stopped");
  assert.equal(svc.read_only, true);
  assert.equal(svc.init, true);
  assert.deepEqual(svc.cap_drop, ["ALL"]);
  assert.ok(svc.security_opt.includes("no-new-privileges:true"));
  assert.ok(svc.tmpfs.some((t) => t.startsWith("/tmp:")));
  assert.equal(svc.build.context, "../../..");
  assert.equal(svc.build.dockerfile, "apps/web/ops/Dockerfile");
  assert.equal(svc.build.args.VITE_SERVER_URL, "${VITE_SERVER_URL:-https://app.opensquadron.com}");
  assert.equal(svc.build.args.VITE_LANDING_SQUADRON, "${VITE_LANDING_SQUADRON:-}");
  assert.equal(svc.build.args.VITE_REPO_URL, "${VITE_REPO_URL:-}");
  assert.equal(svc.build.args.VITE_APK_URL, "${VITE_APK_URL:-}");
  assert.equal(svc.build.args.ANDROID_CERT_SHA256, "${ANDROID_CERT_SHA256:-}");
  assert.ok(svc.healthcheck.test.join(" ").includes("http://127.0.0.1:27462/healthz"));

  // Dockerfile and dockerignore
  const dockerfile = readFileSync(join(OPS_DIR, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS builder$/m);
  assert.match(dockerfile, /^FROM caddy:2-alpine AS runtime$/m);
  assert.match(dockerfile, /^ARG VITE_SERVER_URL=https:\/\/app\.opensquadron\.com$/m);
  assert.match(dockerfile, /COPY docs\/decisions\/owner\.json docs\/decisions\/owner\.json/);
  assert.match(dockerfile, /COPY proof\/ proof\//);
  assert.match(dockerfile, /RUN caddy validate --config \/etc\/caddy\/Caddyfile --adapter caddyfile/);
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.match(dockerfile, /^EXPOSE 27462$/m);
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.doesNotMatch(dockerfile, /\brm\s+[^\n;#]*(?:\$|`)/);

  const dockerignore = readFileSync(join(OPS_DIR, "Dockerfile.dockerignore"), "utf8");
  assert.match(dockerignore, /^!docs\/decisions\/owner\.json$/m);
  assert.doesNotMatch(dockerignore, /^proof\/?$/m);

  // cloudflared-ingress.example.yml
  const tunnelDoc = parseYaml(join(OPS_DIR, "cloudflared-ingress.example.yml")) as {
    tunnel: string;
    ingress: Array<{ hostname?: string; service: string }>;
  };
  assert.equal(tunnelDoc.tunnel, t0.tunnel.id);
  const byHost = new Map(tunnelDoc.ingress.filter((r) => r.hostname).map((r) => [r.hostname!, r.service]));
  assert.equal(byHost.get(appHost), "http://127.0.0.1:27462");
  const lastRule = tunnelDoc.ingress[tunnelDoc.ingress.length - 1];
  assert.equal(lastRule?.hostname, undefined);
  assert.equal(lastRule?.service, "http_status:404");
});

test("deploy.sh --check validates config read-only and scripts obey safety rules", () => {
  const deployPath = join(OPS_DIR, "deploy.sh");
  const healthPath = join(OPS_DIR, "health.sh");
  const deploySrc = readFileSync(deployPath, "utf8");
  const healthSrc = readFileSync(healthPath, "utf8");

  assert.doesNotMatch(deploySrc, /\brm\s+[^\n;#]*(?:\$|`)/);
  assert.doesNotMatch(healthSrc, /\brm\s+[^\n;#]*(?:\$|`)/);
  assert.doesNotMatch(deploySrc, /docker\s+(?:stop|restart|rm|kill|build|compose[^\n]*)\s+[^\n]*opensquadron-server/);

  const checkOk = spawnSync(deployPath, ["--check"], { encoding: "utf8" });
  assert.equal(checkOk.status, 0, `deploy.sh --check failed: ${checkOk.stderr}`);
  assert.match(checkOk.stdout, /project_name:\s+opensquadron-web/);
  assert.match(checkOk.stdout, /container_name:\s+opensquadron-web/);
  assert.match(checkOk.stdout, /listen_local:\s+127\.0\.0\.1:27462/);
  assert.match(checkOk.stdout, /upstream_api:\s+127\.0\.0\.1:27461/);
  assert.match(checkOk.stdout, /mcp_endpoint:\s+https:\/\/app\.opensquadron\.com\/mcp/);
  assert.match(checkOk.stdout, /oauth_issuer:\s+https:\/\/app\.opensquadron\.com/);
  assert.match(checkOk.stdout, /vite_server:\s+https:\/\/app\.opensquadron\.com/);
  assert.match(checkOk.stdout, /app_host:\s+app\.opensquadron\.com/);
  assert.match(checkOk.stdout, /tunnel_id:\s+00000000-0000-0000-0000-000000000000/);

  const noArgs = spawnSync(deployPath, [], { encoding: "utf8" });
  assert.equal(noArgs.status, 2);
});

test("health.sh verifies /healthz locally and over TLS with Cloudflare Access headers", async () => {
  const dir = makeTempDir("osq-web-health-");
  const localSock = join(dir, "local.sock");
  const remoteSock = join(dir, "remote.sock");
  const missingSock = join(dir, "missing.sock");
  const healthScript = join(OPS_DIR, "health.sh");

  const localServer = createHttpServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("ok\n");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    localServer.once("error", rejectListen);
    localServer.listen(localSock, () => resolveListen());
  });

  const { certPath, keyPath } = generateTlsMaterial(dir, "app.opensquadron.com");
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
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("ok\n");
    },
  );
  await new Promise<void>((resolveListen, rejectListen) => {
    remoteServer.once("error", rejectListen);
    remoteServer.listen(remoteSock, () => resolveListen());
  });

  try {
    // 1. Local check succeeds with one PASS line.
    const localPass = await runAsync(healthScript, ["--local-socket", localSock]);
    assert.equal(localPass.status, 0, `expected local PASS, got: ${localPass.stdout} ${localPass.stderr}`);
    assert.equal(localPass.stdout.trim(), "PASS local=200");

    // 2. Local + HTTPS host with Access headers succeeds without leaking credentials.
    const bothPass = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "app.opensquadron.com"],
      {
        PATH: process.env.PATH ?? "",
        CF_ACCESS_CLIENT_ID: expectedId,
        CF_ACCESS_CLIENT_SECRET: expectedSecret,
      },
    );
    assert.equal(bothPass.status, 0, `expected combined PASS, got: ${bothPass.stdout} ${bothPass.stderr}`);
    assert.equal(seenId, expectedId);
    assert.equal(seenSecret, expectedSecret);
    assert.equal(bothPass.stdout.trim(), "PASS local=200 https://app.opensquadron.com/healthz=200");
    assert.ok(!bothPass.stdout.includes(expectedSecret) && !bothPass.stderr.includes(expectedSecret));
    assert.ok(!bothPass.stdout.includes(expectedId) && !bothPass.stderr.includes(expectedId));

    // 3. Missing Access headers -> 403 FAIL.
    const missingAuth = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "app.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(missingAuth.status, 1);
    assert.equal(missingAuth.stdout.trim(), "FAIL local=200 https://app.opensquadron.com/healthz=403_access_or_auth");

    // 4. Incomplete Access env -> FAIL access_headers=incomplete.
    const halfAuth = await runAsync(
      healthScript,
      ["--local-socket", localSock, "app.opensquadron.com"],
      { PATH: process.env.PATH ?? "", CF_ACCESS_CLIENT_ID: expectedId },
    );
    assert.equal(halfAuth.status, 1);
    assert.equal(halfAuth.stdout.trim(), "FAIL access_headers=incomplete");

    // 5. Cloudflare Access 302 redirect -> FAIL.
    remoteMode = "redirect";
    const redirectFail = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://app.opensquadron.com"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(redirectFail.status, 1);
    assert.equal(redirectFail.stdout.trim(), "FAIL local=200 https://app.opensquadron.com/healthz=302_access_or_auth");

    // 6. HTTP 200 HTML instead of ok -> FAIL.
    remoteMode = "html";
    const htmlFail = await runAsync(
      healthScript,
      ["--local-socket", localSock, "--remote-socket", remoteSock, "--cacert", certPath, "https://app.opensquadron.com/healthz"],
      { PATH: process.env.PATH ?? "" },
    );
    assert.equal(htmlFail.status, 1);
    assert.equal(htmlFail.stdout.trim(), "FAIL local=200 https://app.opensquadron.com/healthz=200_invalid_healthz");

    // 7. Unreachable local socket -> FAIL.
    const localFail = await runAsync(healthScript, ["--local-socket", missingSock, "--timeout", "2"]);
    assert.equal(localFail.status, 1);
    assert.match(localFail.stdout.trim(), /^FAIL local=curl_exit_/);
  } finally {
    await new Promise<void>((resolveClose) => remoteServer.close(() => resolveClose()));
    await new Promise<void>((resolveClose) => localServer.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});
