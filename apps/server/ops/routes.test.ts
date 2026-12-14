import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/core/app.ts";
import { encodeBase58 } from "../src/core/base58.ts";
import { loadConfig } from "../src/core/config.ts";

const host = "app.opensquadron.com";
const issuer = `https://${host}`;
const caddyfile = new URL("../../web/ops/Caddyfile", import.meta.url);

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

test("Caddy preserves the app issuer through OAuth, MCP and member API requests", { timeout: 20_000 }, async (t) => {
  const binary = spawnSync("caddy", ["version"], { encoding: "utf8" });
  if ((binary.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip("Needs Caddy v2");
  assert.equal(binary.status, 0);
  const dir = await mkdtemp(join(tmpdir(), "osq-router-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "static");
  await mkdir(join(root, ".well-known"), { recursive: true });
  await writeFile(join(root, "index.html"), "<main>app</main>");
  await writeFile(join(root, ".well-known", "assetlinks.json"), "[]");
  // A stale file must never shadow discovery.
  await writeFile(join(root, ".well-known", "oauth-protected-resource"), "{}");

  const wallet = generateKeyPairSync("ed25519");
  const address = encodeBase58(wallet.publicKey.export({ type: "spki", format: "der" }).subarray(-32));
  const multisig = encodeBase58(randomBytes(32));
  const app = await createApp(loadConfig({
    PORT: "27461", SIWS_ORIGIN: issuer, MCP_TRUST_PROXY: "true",
    RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:",
  }), {
    routesDirectory: join(dir, "empty-routes"),
    readMember: async (ms, key) => ms === multisig && key === address ? { key, initiate: true, vote: true, execute: true } : null,
    fetcher: async () => { throw new Error("No external requests in the routing fixture"); },
    agent: { env: {} }, mcp: { env: {}, cookieKeys: [randomBytes(32).toString("hex")] },
  });
  t.after(() => app.close());
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    app.app(req, res);
  });
  const apiPort = await listen(upstream);
  t.after(() => new Promise<void>((resolve) => {
    upstream.close(() => resolve());
    upstream.closeAllConnections();
  }));
  const reservation = createServer();
  const port = await listen(reservation);
  t.after(() => { if (reservation.listening) reservation.close(); });
  const config = (await readFile(caddyfile, "utf8"))
    .replace("http://:27462", `http://:${port}`)
    .replace("root * /srv", `root * "${root}"`)
    .replace("127.0.0.1:27461 {", `127.0.0.1:${apiPort} {`);
  assert(config.includes(`reverse_proxy 127.0.0.1:${apiPort} {`));
  assert(config.includes(`http://:${port} {`));
  const filename = join(dir, "Caddyfile");
  await writeFile(filename, config);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const proxy = spawn("caddy", ["run", "--config", filename], {
    cwd: dir, stdio: "ignore",
    env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir },
  });
  const exit = once(proxy, "exit");
  t.after(async () => {
    proxy.kill("SIGTERM");
    const fallback = setTimeout(() => proxy.kill("SIGKILL"), 2000);
    try { await exit; } finally { clearTimeout(fallback); }
  });

  const cookies = new Map<string, string>();
  function call(path: string, body?: Record<string, unknown> | URLSearchParams, headers: Record<string, string> = {}) {
    const form = body instanceof URLSearchParams;
    return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port, path, method: body ? "POST" : "GET",
        headers: {
          host, origin: issuer, "x-forwarded-proto": "http", "x-forwarded-host": "other.example",
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers,
        },
      }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { text += chunk; });
        res.on("end", () => {
          for (const cookie of res.headers["set-cookie"] ?? []) {
            const [pair] = cookie.split(";");
            const pos = pair!.indexOf("=");
            cookies.set(pair!.slice(0, pos), pair!.slice(pos + 1));
          }
          resolve({ status: res.statusCode!, headers: res.headers, text });
        });
        res.on("error", reject);
      });
      req.setTimeout(3000, () => req.destroy(new Error("Local proxy timeout")));
      req.on("error", reject);
      req.end(form ? body.toString() : JSON.stringify(body));
    });
  }
  for (let n = 0; n < 100; n++) {
    if (proxy.exitCode !== null) assert.fail("Caddy failed to start");
    if (await call("/healthz").then((r) => r.text === "ok", () => false)) break;
    await delay(30);
  }
  assert.equal((await call("/healthz")).text, "ok");
  assert.equal((await call("/settings")).text, "<main>app</main>");
  const asset = await call("/.well-known/assetlinks.json");
  assert.equal(asset.text, "[]");
  assert.equal(asset.headers["access-control-allow-origin"], "*");
  for (const path of [
    "/mcp/", "/mcp/admin", "/oauth", "/oauth/token/", "/oauth/authorize/sub/path",
    "/oauth/interaction/id/unknown", "/oauth/assets/other.js", "/api/v10/users", "/api/mcp",
    "/api/oauth/token", "/api/.well-known/oauth-protected-resource", "/.well-known/oauth-unknown",
  ]) assert.equal((await call(path)).status, 404, path);
  assert.deepEqual(seen, []);

  for (const prefix of ["", "/api"]) {
    assert.equal((await call(prefix + "/v1/mcp/clients")).status, 401);
    assert.equal(seen.at(-1), "GET /v1/mcp/clients");
    await call(prefix + "/v1/session", {});
    assert.equal(seen.at(-1), "POST /v1/session");
    const agent = `/v1/squadrons/${multisig}/agent?after=0%2F1`;
    await call(prefix + agent);
    assert.equal(seen.at(-1), `GET ${agent}`);
  }
  const resource = JSON.parse((await call("/.well-known/oauth-protected-resource")).text);
  assert.equal(resource.resource, issuer + "/mcp");
  assert.deepEqual(resource.authorization_servers, [issuer]);
  const metadata = JSON.parse((await call("/.well-known/oauth-authorization-server")).text);
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.authorization_endpoint, issuer + "/oauth/authorize");
  assert.equal(metadata.token_endpoint, issuer + "/oauth/token");
  assert.equal(metadata.registration_endpoint, issuer + "/oauth/register");
  const mcp = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const protocol = { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
  const anonymous = await call("/mcp", mcp, protocol);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["www-authenticate"], `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="read"`);

  // Run the real provider with an in-memory grant and an ephemeral fixture wallet.
  const redirect_uri = "https://client.example/callback";
  const registered = await call("/oauth/register", { redirect_uris: [redirect_uri], client_name: "Local routing test" });
  assert.equal(registered.status, 201);
  const { client_id } = JSON.parse(registered.text);
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id, redirect_uri, response_type: "code", scope: "read", resource: issuer + "/mcp", state: "local",
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const authorization = await call("/oauth/authorize?" + query);
  assert.equal(authorization.status, 303);
  assert(authorization.headers["set-cookie"]?.some(cookie => /;\s*secure\b/i.test(cookie)));
  const path = authorization.headers.location!;
  assert.match(path, /^\/oauth\/interaction\/[A-Za-z0-9_-]+$/);
  const page = await call(path);
  assert.equal(page.status, 200);
  const csrf = /data-csrf="([A-Za-z0-9_-]+)"/.exec(page.text)?.[1];
  assert(csrf);
  assert.equal((await call("/oauth/assets/login.js")).status, 200);
  const challenge = await call(path + "/challenge", { csrf, address, multisig });
  assert.equal(challenge.status, 200);
  const { message } = JSON.parse(challenge.text);
  assert(message.includes("URI: " + issuer + path));
  const signature = encodeBase58(sign(null, Buffer.from(message), wallet.privateKey));
  const completion = await call(path + "/complete", { csrf, proof: { address, message, signature } });
  assert.equal(completion.status, 200);
  const resume = new URL(JSON.parse(completion.text).redirect);
  assert.equal(resume.origin, issuer);
  assert.match(resume.pathname, /^\/oauth\/authorize\/[A-Za-z0-9_-]+$/);
  const finished = await call(resume.pathname + resume.search);
  assert.equal(finished.status, 303);
  const callback = new URL(finished.headers.location!);
  assert.equal(callback.origin + callback.pathname, redirect_uri);
  const code = callback.searchParams.get("code");
  assert(code);
  const token = await call("/oauth/token", new URLSearchParams({
    grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier: verifier, resource: issuer + "/mcp",
  }));
  assert.equal(token.status, 200);
  const { access_token } = JSON.parse(token.text);
  const listed = await call("/mcp", mcp, { ...protocol, authorization: "Bearer " + access_token });
  assert.equal(listed.status, 200);
  assert(JSON.parse(listed.text).result.tools.length > 0);
  const revoked = await call("/oauth/revoke", new URLSearchParams({ client_id, token: access_token }));
  assert.equal(revoked.status, 200);
  assert.equal((await call("/mcp", mcp, { ...protocol, authorization: "Bearer " + access_token })).status, 401);
});
