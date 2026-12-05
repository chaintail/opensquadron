import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { HealthResponseSchema } from "@opensquadron/contracts";
import { createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import { NotificationStore } from "../notify/index.ts";
import { localRpc } from "../watcher/test-rpc.ts";
import { loadConfig, startServer } from "./index.ts";
import { fcmAccessToken } from "./notifications.ts";
import { Store } from "./store.ts";

const origin = "https://treasury.example";
const config = (env: NodeJS.ProcessEnv = {}) => loadConfig({
  PORT: "38001", SIWS_ORIGIN: origin, DATABASE_PATH: ":memory:", ...env,
});
const enabledEnv = { TELEGRAM_BOT_TOKEN: "offline-test-token", HELIUS_RPC_URL: "https://a.test", ORBITFLARE_RPC_URL: "https://b.test" };

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "wire-srv05-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function call(socketPath: string, path: string, method = "GET", body?: unknown, token?: string) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: {
      "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        try { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
      res.on("error", reject);
    });
    req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
function squadron(databasePath: string, channel: "telegram" | "fcm" = "telegram") {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  createVaultTransaction(svm, squad, [new TransactionInstruction({ programId: SystemProgram.programId,
    data: systemTransferData(1n), keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }] })]);
  requireSuccess(propose(svm, squad));
  const multisig = squad.multisigPda.toBase58();
  const owner = squad.member.publicKey.toBase58();
  const registration = { multisig, channel, target: channel === "telegram" ? "12345" : "offline-fcm-device", events: ["proposal.new" as const] };
  const store = new Store(databasePath);
  try { new NotificationStore(store.db).register(owner, registration); }
  finally { store.close(); }
  return { rpc: localRpc(svm), multisig, owner, registration };
}

test("server startup delivers a fixture squadron's new proposal exactly once across a full restart", async t => {
  const dir = await directory(t);
  const databasePath = join(dir, "server.sqlite");
  const fixture = squadron(databasePath);
  const socketPath = join(dir, "http.sock");
  const sends: { chat_id: string; text: string }[] = [];
  const delivered = Promise.withResolvers<void>();
  const options = { socketPath, routesDirectory: join(dir, "routes"),
    readMember: async () => ({ key: fixture.owner, initiate: true, vote: true, execute: true }),
    notifications: { rpc: fixture.rpc },
    fetcher: (async (url, init) => {
      assert.equal(String(url), "https://api.telegram.org/botoffline-test-token/sendMessage");
      sends.push(JSON.parse(init!.body as string)); delivered.resolve();
      return Response.json({ ok: true });
    }) satisfies typeof fetch,
  };
  const settings = config({ ...enabledEnv, DATABASE_PATH: databasePath });
  let server = await startServer(settings, options);
  t.after(() => server.close());
  await delivered.promise;
  await server.notifications.runtime!.watcher.drain(); await setImmediate();
  assert.equal(sends.length, 1); assert.equal(sends[0]!.chat_id, "12345");
  assert.match(sends[0]!.text, /New proposal/i);
  assert.ok(sends[0]!.text.includes(`${origin}/s/${fixture.multisig}/p/1`));
  const response = await call(socketPath, "/v1/health");
  assert.equal(response.status, 200);
  assert.equal(HealthResponseSchema.parse(response.body).providers.find(p => p.id === "proposal-watcher")?.reason, "running");
  // The same runtime serves the existing authorized device router and durable database.
  assert.equal((await call(socketPath, "/v1/devices", "POST", fixture.registration)).status, 401);
  const session = server.core.store.issueSession(fixture.owner, "offline-nonce", Date.now() + 60_000, Date.now() + 60_000)!;
  assert.equal((await call(socketPath, "/v1/devices", "POST", fixture.registration, session.token)).status, 201);
  const closing = server.close(); assert.equal(server.close(), closing); await closing;
  assert.throws(() => server.core.store.db.prepare("SELECT 1"), /closed|not open/i);
  server = await startServer(settings, options);
  await server.notifications.runtime!.watcher.drain(); await setImmediate();
  const observation = server.notifications.runtime!.store.observation(fixture.multisig, "1");
  assert.equal(observation?.status, "active");
  assert.equal(server.notifications.health().reason, "running");
  assert.equal((await server.notifications.runtime!.watcher.poll()).queued, 0);
  assert.equal(sends.length, 1);
});

test("shutdown waits for an in-flight notification before closing SQLite", async t => {
  const dir = await directory(t);
  const databasePath = join(dir, "server.sqlite");
  const fixture = squadron(databasePath);
  const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const server = await startServer(config({ ...enabledEnv, DATABASE_PATH: databasePath }), {
    socketPath: join(dir, "http.sock"), routesDirectory: join(dir, "routes"),
    notifications: { rpc: fixture.rpc }, fetcher: async () => {
      entered.resolve(); await release.promise; return Response.json({ ok: true });
    },
  });
  t.after(() => server.close());
  await entered.promise;
  let closed = false; const closing = server.close().then(() => { closed = true; });
  await setImmediate();
  assert.equal(closed, false);
  assert.equal(server.core.store.db.prepare("SELECT count(*) AS n FROM notify_deliveries WHERE delivered=0").get()?.n, 1);
  release.resolve(); await closing;
  assert.equal(server.notifications.health().reason, "stopped");
  const reopened = new Store(databasePath);
  try { assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM notify_deliveries WHERE delivered=1").get()?.n, 1); }
  finally { reopened.close(); }
});

test("no credentials disables the watcher without polling, notification tables or device routes", async t => {
  const dir = await directory(t); const socketPath = join(dir, "http.sock");
  const server = await startServer(config({ RPC_URL: "http://127.0.0.1:9/" }), { socketPath, routesDirectory: join(dir, "routes"),
    fetcher: async () => { assert.fail("Disabled watcher must not fetch"); },
  });
  t.after(() => server.close());
  assert.equal(server.notifications.runtime, undefined);
  assert.equal(server.core.store.db.prepare("SELECT name FROM sqlite_master WHERE name='notify_devices'").get(), undefined);
  const health = HealthResponseSchema.parse((await call(socketPath, "/v1/health")).body);
  assert.deepEqual(health.providers.find(p => p.id === "proposal-watcher"), { id: "proposal-watcher", kind: "rpc", ok: true, reason: "disabled" });
  assert.equal((await call(socketPath, "/v1/devices", "POST", {})).status, 404);
});

for (const failure of ["poll", "delivery"] as const) {
  test(`health reports a ${failure} failure without exposing provider errors`, async t => {
    const dir = await directory(t); const socketPath = join(dir, "http.sock");
    const databasePath = join(dir, "server.sqlite"); const fixture = squadron(databasePath);
    if (failure === "poll") fixture.rpc.readVerified = async () => { throw new Error("provider-secret"); };
    const server = await startServer(config({ ...enabledEnv, DATABASE_PATH: databasePath }), {
      socketPath, routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
      fetcher: async () => Response.json({ error: "provider-secret" }, { status: 503 }),
    });
    t.after(() => server.close());
    await server.notifications.runtime!.watcher.drain(); await setImmediate();
    const body = (await call(socketPath, "/v1/health")).body;
    const status = HealthResponseSchema.parse(body).providers.find(p => p.id === "proposal-watcher");
    assert.equal(status?.ok, false); assert.equal(status?.reason, `${failure}_failed`);
    assert.ok(!JSON.stringify(body).includes("provider-secret"));
  });
}

test("a failed listener never starts a poll or sends a notification", async t => {
  const dir = await directory(t); const socketPath = join(dir, "http.sock");
  const server = await startServer(config({ RPC_URL: "http://127.0.0.1:9/" }), { socketPath, routesDirectory: join(dir, "routes") });
  t.after(() => server.close());
  const databasePath = join(dir, "competitor.sqlite"); const fixture = squadron(databasePath);
  await assert.rejects(startServer(config({ ...enabledEnv, DATABASE_PATH: databasePath }), {
    socketPath, routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
    fetcher: async () => { assert.fail("Listener failure must not send"); },
  }), { code: "EADDRINUSE" });
  const reopened = new Store(databasePath);
  try { assert.equal(new NotificationStore(reopened.db).observation(fixture.multisig, "1"), undefined); }
  finally { reopened.close(); }
});

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = { project_id: "treasury-test", client_email: "server@treasury-test.iam.gserviceaccount.com",
  private_key: rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString() };

test("FCM-only environment starts the watcher and delivers through the authenticated FCM sink", async t => {
  const dir = await directory(t); const databasePath = join(dir, "server.sqlite");
  const fixture = squadron(databasePath, "fcm"); const urls: string[] = [];
  const fakeToken = randomBytes(24).toString("base64url");
  const server = await startServer(config({ DATABASE_PATH: databasePath, HELIUS_RPC_URL: "https://a.test",
    ORBITFLARE_RPC_URL: "https://b.test", FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) }), {
    socketPath: join(dir, "http.sock"), routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
    fetcher: async (url, init) => {
      urls.push(String(url));
      if (String(url) === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: fakeToken, expires_in: 3600, token_type: "Bearer" });
      }
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${fakeToken}`);
      const message = JSON.parse(init!.body as string).message;
      assert.equal(message.token, "offline-fcm-device"); assert.equal(message.data.type, "proposal.new");
      return Response.json({ name: "projects/treasury-test/messages/offline-1" });
    },
  });
  t.after(() => server.close());
  await server.notifications.runtime!.watcher.drain(); await setImmediate();
  assert.deepEqual(urls, ["https://oauth2.googleapis.com/token", "https://fcm.googleapis.com/v1/projects/treasury-test/messages:send"]);
  assert.equal(server.notifications.health().reason, "running");
});

test("notification environment validates independent hosts and credentials without exposing values", () => {
  assert.equal(config().notifications.telegramBotToken, undefined);
  assert.throws(() => config({ ...enabledEnv, SIWS_ORIGIN: "http://localhost" }), /HTTPS for notification links/);
  assert.throws(() => config({ TELEGRAM_BOT_TOKEN: "sensitive-token" }), error =>
    error instanceof Error && error.message.includes("two independent RPC hosts") && !error.message.includes("sensitive-token"));
  for (const url of ["https://a.test/other-key", "https://a.test.:443/"]) {
    assert.throws(() => config({ ...enabledEnv, ORBITFLARE_RPC_URL: url }), /independent RPC hosts/);
  }
  for (const env of [{ WATCHER_POLL_INTERVAL_MS: "999" }, { FCM_SERVICE_ACCOUNT_JSON: "sensitive-json" },
    { FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...account, private_key: "sensitive-key" }) }]) {
    assert.throws(() => config(env), error => error instanceof Error && !error.message.includes("sensitive"));
  }
  const fcm = config({ HELIUS_RPC_URL: "https://a.test", ORBITFLARE_RPC_URL: "https://b.test", FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) });
  assert.equal(fcm.notifications.fcmServiceAccount?.project_id, account.project_id);
});

test("watcher accepts any second configured endpoint of a distinct provider and rejects same-provider subdomains", () => {
  // Default RPC_URL (solana.com) + READ_RPC_SECONDARY (publicnode.com) satisfies the watcher rule without ORBITFLARE_RPC_URL.
  const viaSecondary = config({ TELEGRAM_BOT_TOKEN: "tok", READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com" });
  assert.deepEqual(viaSecondary.notifications.rpcUrls, ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]);

  // HELIUS_RPC_URL + READ_RPC_SECONDARY satisfies the watcher rule without ORBITFLARE_RPC_URL.
  const heliusAndSecondary = config({
    TELEGRAM_BOT_TOKEN: "tok",
    HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=k1",
    READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com",
  });
  assert.deepEqual(heliusAndSecondary.notifications.rpcUrls, [
    "https://mainnet.helius-rpc.com/?api-key=k1",
    "https://solana-rpc.publicnode.com",
  ]);

  // HELIUS_RPC_URL + explicit RPC_URL from another provider satisfies the watcher rule.
  const heliusAndExplicitRpc = config({
    TELEGRAM_BOT_TOKEN: "tok",
    HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=k1",
    RPC_URL: "https://api.mainnet-beta.solana.com",
  });
  assert.deepEqual(heliusAndExplicitRpc.notifications.rpcUrls, [
    "https://mainnet.helius-rpc.com/?api-key=k1",
    "https://api.mainnet-beta.solana.com",
  ]);

  // Two subdomains of the same registrable provider domain are rejected (checkEndpointPair domain comparison).
  assert.throws(() => config({
    TELEGRAM_BOT_TOKEN: "tok",
    HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=k1",
    READ_RPC_SECONDARY: "https://rpc.helius-rpc.com/?api-key=k2",
  }), /two independent RPC hosts/);

  assert.throws(() => config({
    TELEGRAM_BOT_TOKEN: "tok",
    RPC_URL: "https://api.mainnet-beta.solana.com",
    READ_RPC_SECONDARY: "https://rpc.solana.com",
  }), /two independent RPC hosts/);

  // Plain HTTP non-loopback endpoints are rejected by the signing-pair rule.
  assert.throws(() => config({
    TELEGRAM_BOT_TOKEN: "tok",
    RPC_URL: "http://a.test",
    READ_RPC_SECONDARY: "http://b.test",
  }), /two independent RPC hosts/);
});

test("FCM_SERVICE_ACCOUNT_FILE loads a service account from disk, rejects conflicts and never leaks file contents", async t => {
  const dir = await directory(t);
  const validPath = join(dir, "fcm.json");
  await writeFile(validPath, JSON.stringify(account), { mode: 0o600 });

  const fromFile = config({
    READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com",
    FCM_SERVICE_ACCOUNT_FILE: validPath,
  });
  assert.equal(fromFile.notifications.fcmServiceAccount?.project_id, account.project_id);
  assert.equal(fromFile.notifications.fcmServiceAccount?.client_email, account.client_email);

  // Delivery works identically when configured via FCM_SERVICE_ACCOUNT_FILE.
  const databasePath = join(dir, "server.sqlite");
  const fixture = squadron(databasePath, "fcm");
  const urls: string[] = [];
  const fakeToken = randomBytes(24).toString("base64url");
  const server = await startServer(config({
    DATABASE_PATH: databasePath,
    READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com",
    FCM_SERVICE_ACCOUNT_FILE: validPath,
  }), {
    socketPath: join(dir, "http.sock"), routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
    fetcher: async (url) => {
      urls.push(String(url));
      if (String(url) === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: fakeToken, expires_in: 3600, token_type: "Bearer" });
      }
      return Response.json({ name: "projects/treasury-test/messages/offline-file-1" });
    },
  });
  t.after(() => server.close());
  await server.notifications.runtime!.watcher.drain(); await setImmediate();
  assert.deepEqual(urls, ["https://oauth2.googleapis.com/token", "https://fcm.googleapis.com/v1/projects/treasury-test/messages:send"]);

  // Specifying both inline JSON and file path fails cleanly.
  assert.throws(() => config({
    READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com",
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account),
    FCM_SERVICE_ACCOUNT_FILE: validPath,
  }), /FCM_SERVICE_ACCOUNT_JSON.*FCM_SERVICE_ACCOUNT_FILE/);

  // Missing or invalid file fails naming only FCM_SERVICE_ACCOUNT_FILE without exposing secrets.
  const badPath = join(dir, "bad-fcm.json");
  await writeFile(badPath, JSON.stringify({ ...account, private_key: "sensitive-pem" }), { mode: 0o600 });
  for (const candidate of [join(dir, "missing.json"), badPath, dir]) {
    assert.throws(() => config({
      READ_RPC_SECONDARY: "https://solana-rpc.publicnode.com",
      FCM_SERVICE_ACCOUNT_FILE: candidate,
    }), (error) => error instanceof Error && error.message.includes("FCM_SERVICE_ACCOUNT_FILE") && !error.message.includes("sensitive-pem"));
  }
});

test("loadConfig accepts empty strings for every defaulted or optional setting while still rejecting empty required settings", () => {
  const loaded = loadConfig({
    HOST: "",
    PORT: "27461",
    DATABASE_PATH: "",
    SIWS_ORIGIN: "https://app.opensquadron.com",
    SIWS_CHAIN_ID: "",
    SESSION_TTL_MS: "",
    SIWS_MAX_AGE_MS: "",
    RPC_URL: "",
    RPC_TIMEOUT_MS: "",
    RATE_LIMIT_WINDOW_MS: "",
    RATE_LIMIT_MAX: "",
    SESSION_RATE_LIMIT_MAX: "",
    TELEGRAM_BOT_TOKEN: "",
    FCM_SERVICE_ACCOUNT_JSON: "",
    FCM_SERVICE_ACCOUNT_FILE: "",
    HELIUS_RPC_URL: "",
    ORBITFLARE_RPC_URL: "",
    READ_RPC_SECONDARY: "",
    WATCHER_POLL_INTERVAL_MS: "",
    MCP_ISSUER: "",
    MCP_COOKIE_KEYS: "",
    MCP_TRUST_PROXY: "",
  });
  assert.equal(loaded.host, "127.0.0.1");
  assert.equal(loaded.port, 27461);
  assert.equal(loaded.siwsChainId, "mainnet");
  assert.equal(loaded.rpcUrl, "https://api.mainnet-beta.solana.com");
  assert.equal(loaded.sessionTtlMs, 86_400_000);
  assert.equal(loaded.notifications.intervalMs, 15_000);
  assert.equal(loaded.mcp.issuer, "https://app.opensquadron.com");
  assert.equal(loaded.mcp.trustProxy, false);

  assert.throws(() => loadConfig({ PORT: "", SIWS_ORIGIN: "https://app.opensquadron.com" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "27461", SIWS_ORIGIN: "" }), /SIWS_ORIGIN/);
});

test("FCM OAuth provider signs, caches and refreshes a bounded token using the service account", async () => {
  let now = 1_800_000_000_000; let calls = 0;
  const accessToken = fcmAccessToken(account, async (url, init) => {
    calls++; assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(init?.redirect, "error"); assert.ok(init?.signal);
    const body = new URLSearchParams(init?.body as string);
    assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const jwt = body.get("assertion")!.split(".");
    assert.equal(verify("RSA-SHA256", Buffer.from(jwt.slice(0, 2).join(".")), rsa.publicKey, Buffer.from(jwt[2]!, "base64url")), true);
    const claims = JSON.parse(Buffer.from(jwt[1]!, "base64url").toString());
    assert.equal(claims.iss, account.client_email); assert.equal(claims.exp - claims.iat, 3600);
    return Response.json({ access_token: `offline-token-${calls}`, expires_in: 3600, token_type: "Bearer" });
  }, () => now);
  assert.deepEqual(await Promise.all([accessToken(), accessToken()]), ["offline-token-1", "offline-token-1"]);
  assert.equal(await accessToken(), "offline-token-1"); assert.equal(calls, 1);
  now += 3_540_000; assert.equal(await accessToken(), "offline-token-2"); assert.equal(calls, 2);
  for (const fetcher of [async () => { throw new Error("credential-secret"); },
    async () => Response.json({ access_token: "secret", expires_in: 99999, token_type: "Bearer" })]) {
    const failed = fcmAccessToken(account, fetcher);
    await assert.rejects(failed(), { message: "FCM access token is unavailable" });
  }
});
