import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { HealthResponseSchema, SessionResponseSchema } from "@opensquadron/contracts";
import { createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import { fcmScope, NotificationStore } from "../notify/index.ts";
import { fakeTelegram } from "../notify/fakeTelegram.spec.ts";
import { encodeBase58 } from "./base58.ts";
import { localRpc } from "../watcher/test-rpc.ts";
import { loadConfig, startServer } from "./index.ts";
import { fcmAccessToken } from "./notifications.ts";
import { Store } from "./store.ts";

const origin = "https://treasury.example";
const config = (env: NodeJS.ProcessEnv = {}) => loadConfig({
  PORT: "38001", SIWS_ORIGIN: origin, DATABASE_PATH: ":memory:", ...env,
});
const bot = fakeTelegram();
const independent = { HELIUS_RPC_URL: "https://a.test", ORBITFLARE_RPC_URL: "https://b.test" };
const enabledEnv = { ...independent, TELEGRAM_BOT_TOKEN: bot.config.botToken,
  TELEGRAM_BOT_USERNAME: bot.pairing.username, TELEGRAM_WEBHOOK_SECRET: bot.pairing.webhookSecret };
const member = async (_multisig: string, key: string) => ({ key, initiate: true, vote: true, execute: true });

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "wire-srv05-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function call(socketPath: string, path: string, method = "GET", body?: unknown, token?: string, secret?: string) {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: {
      "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(bytes ? { "content-length": bytes.length } : {}),
      ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        try { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
      res.on("error", reject);
    });
    req.on("error", reject); req.end(bytes);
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
  const scope = channel === "telegram" ? bot.binding.scope : fcmScope(account.project_id);
  try { new NotificationStore(store.db).register(owner, registration, { scope, registeredAt: Date.now() - 1000 }); }
  finally { store.close(); }
  return { rpc: localRpc(svm), multisig, owner, registration };
}

test("server startup delivers a fixture squadron's new proposal exactly once across a full restart", async t => {
  const dir = await directory(t);
  const databasePath = join(dir, "server.sqlite");
  const fixture = squadron(databasePath);
  const socketPath = join(dir, "http.sock");
  const sends: { chat_id: string; text: string; reply_markup: { inline_keyboard: [[{ url: string }]] } }[] = [];
  const options = { socketPath, routesDirectory: join(dir, "routes"),
    readMember: async () => ({ key: fixture.owner, initiate: true, vote: true, execute: true }),
    notifications: { rpc: fixture.rpc },
    fetcher: (async (url, init) => {
      assert.ok(String(url) === "https://api.telegram.org/bot" + bot.config.botToken + "/sendMessage");
      sends.push(JSON.parse(init!.body as string));
      return Response.json({ ok: true });
    }) satisfies typeof fetch,
  };
  const settings = config({ ...enabledEnv, DATABASE_PATH: databasePath });
  let server = await startServer(settings, options);
  t.after(() => server.close());
  await server.notifications.runtime!.watcher.drain(); await setImmediate();
  assert.equal(sends.length, 1); assert.equal(sends[0]!.chat_id, "12345");
  assert.equal(sends[0]!.text, "OpenSquadron\nOpen the app to review an update.");
  assert.equal(sends[0]!.reply_markup.inline_keyboard[0][0].url, `${origin}/s/${fixture.multisig}/proposals/1`);
  const response = await call(socketPath, "/v1/health");
  assert.equal(response.status, 200);
  assert.equal(HealthResponseSchema.parse(response.body).providers.find(p => p.id === "proposal-watcher")?.reason, "running");
  // The same runtime serves the existing authorized device router and durable database.
  assert.equal((await call(socketPath, "/v1/devices", "POST", fixture.registration)).status, 401);
  const session = server.core.store.issueSession(fixture.owner, "offline-nonce", Date.now() + 60_000, Date.now() + 60_000)!;
  assert.equal((await call(socketPath, "/v1/devices", "POST", fixture.registration, session.token)).status, 400);
  const status = await call(socketPath, "/v1/notify/telegram?multisig=" + fixture.multisig, "GET", undefined, session.token);
  assert.equal(status.status, 200);
  assert.equal((status.body as { linked: boolean }).linked, true);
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
    notifications: { rpc: fixture.rpc }, readMember: member, fetcher: async () => {
      entered.resolve(); await release.promise; return Response.json({ ok: true });
    },
  });
  t.after(() => server.close());
  await Promise.race([entered.promise, server.notifications.runtime!.watcher.drain().then(() =>
    assert.fail("The watcher completed before the test delivery started"))]);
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
  assert.deepEqual((await call(socketPath, "/v1/notify/telegram/availability")).body, { available: false, management: false });
});

for (const failure of ["poll", "delivery"] as const) {
  test(`health reports a ${failure} failure without exposing provider errors`, async t => {
    const dir = await directory(t); const socketPath = join(dir, "http.sock");
    const databasePath = join(dir, "server.sqlite"); const fixture = squadron(databasePath);
    if (failure === "poll") fixture.rpc.readVerified = async () => { throw new Error("provider-secret"); };
    const server = await startServer(config({ ...enabledEnv, DATABASE_PATH: databasePath }), {
      socketPath, routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
      readMember: member, fetcher: async () => Response.json({ error: "provider-secret" }, { status: 503 }),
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
    readMember: member,
    socketPath: join(dir, "http.sock"), routesDirectory: join(dir, "routes"), notifications: { rpc: fixture.rpc },
    fetcher: async (url, init) => {
      urls.push(String(url));
      if (String(url) === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: fakeToken, expires_in: 3600, token_type: "Bearer" });
      }
      assert.ok(new Headers(init?.headers).get("authorization") === `Bearer ${fakeToken}`);
      const message = JSON.parse(init!.body as string).message;
      assert.equal(message.token, "offline-fcm-device");
      assert.equal(message.notification, undefined);
      assert.deepEqual(message.data, { type: "proposal.new", multisig: fixture.multisig, index: "1" });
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
    readMember: member,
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
    TELEGRAM_BOT_USERNAME: "",
    TELEGRAM_WEBHOOK_SECRET: "",
    APNS_TEAM_ID: "",
    APNS_KEY_ID: "",
    APNS_TOPIC: "",
    APNS_ENVIRONMENT: "",
    APNS_PRIVATE_KEY_BASE64: "",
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

async function signedSession(socketPath: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const address = encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  const now = Date.now(), expiration = now + 600_000;
  const message = [
    "treasury.example wants you to sign in with your Solana account:", address, "",
    "Sign in to OpenSquadron for this tab.", "", "URI: https://treasury.example/",
    "Version: 1", "Chain ID: mainnet", "Nonce: " + randomBytes(16).toString("hex"),
    "Issued At: " + new Date(now).toISOString(), "Expiration Time: " + new Date(expiration).toISOString(),
  ].join("\n");
  const signature = encodeBase58(sign(null, Buffer.from(message), privateKey));
  const response = await call(socketPath, "/v1/session", "POST", { address, message, signature });
  assert.equal(response.status, 200);
  const authenticated = SessionResponseSchema.parse(response.body);
  assert.equal(authenticated.address, address);
  assert.equal(authenticated.expiresAt, expiration);
  return authenticated;
}

function appleConfig() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    APNS_TEAM_ID: "A123456789", APNS_KEY_ID: "B123456789", APNS_TOPIC: "test.example.OpenSquadron",
    APNS_ENVIRONMENT: "sandbox",
    APNS_PRIVATE_KEY_BASE64: Buffer.from(privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64"),
  };
}

test("private senders require complete, separate settings, independent reads and HTTPS", () => {
  const apple = appleConfig();
  assert.throws(() => config({ ...independent, TELEGRAM_BOT_USERNAME: bot.pairing.username }), /Telegram pairing/);
  assert.throws(() => config({ ...enabledEnv, TELEGRAM_BOT_USERNAME: undefined }), /Telegram pairing/);
  assert.throws(() => config({ ...enabledEnv, TELEGRAM_BOT_USERNAME: "https://t.me/pretender" }), /Invalid Telegram/);
  assert.throws(() => config({ ...enabledEnv, TELEGRAM_WEBHOOK_SECRET: "short" }), /Invalid Telegram/);
  assert.throws(() => config({ ...independent, ...apple, APNS_TEAM_ID: "" }), error =>
    error instanceof Error && error.message === "Invalid server configuration for Apple notifications");
  assert.throws(() => config({ ...apple }), /two independent RPC hosts/);
  assert.throws(() => config({ ...independent, ...apple, SIWS_ORIGIN: "http://localhost" }), /HTTPS/);
  const active = config({ ...enabledEnv, ...apple }).notifications;
  assert.equal(active.apns?.environment, "sandbox");
  assert.equal(active.telegram?.pairing.username, bot.pairing.username);
  assert.ok(!JSON.stringify(active.apns).includes(apple.APNS_PRIVATE_KEY_BASE64));
  assert.equal(config({ ...independent, TELEGRAM_BOT_TOKEN: bot.config.botToken }).notifications.telegram, undefined);
});

test("signed-in members register Apple devices, receive private updates and revoke after offboarding", async t => {
  const dir = await directory(t), socketPath = join(dir, "http.sock");
  const multisig = Keypair.generate().publicKey.toBase58();
  const target = randomBytes(38).toString("hex"), events = ["proposal.new"];
  const device = { multisig, channel: "apns", target, events };
  let canRead = true, closed = false;
  const sent: unknown[] = [];
  const server = await startServer(config({ ...independent, ...appleConfig() }), {
    socketPath, routesDirectory: join(dir, "routes"),
    readMember: async (ms, key) => canRead ? member(ms, key) : null,
    fetcher: async () => assert.fail("No external transport was expected"),
    notifications: { rpc: localRpc(makeSvm()), apnsDriver: {
      async send(post) {
        assert.ok(post.target === target && post.topic === "test.example.OpenSquadron");
        assert.ok(post.bearer.length > 50);
        sent.push(JSON.parse(post.body));
        return { status: 200 };
      },
      close() { closed = true; },
    } },
  });
  t.after(() => server.close());
  const runtime = server.notifications.runtime!;
  await runtime.watcher.drain();
  assert.equal((await call(socketPath, "/v1/devices", "POST", device)).status, 401);
  const { token } = await signedSession(socketPath);
  const stranger = await signedSession(socketPath);
  canRead = false;
  assert.equal((await call(socketPath, "/v1/devices", "POST", device, token)).status, 403);
  canRead = true;
  for (const invalid of ["aaZZ", "ABCDEF", "abc", "aa".repeat(1024)]) {
    assert.equal((await call(socketPath, "/v1/devices", "POST", { ...device, target: invalid }, token)).status, 400);
  }
  const registered = await call(socketPath, "/v1/devices", "POST", device, token);
  assert.equal(registered.status, 201);
  const id = (registered.body as { id: string }).id;
  assert.ok(id);
  assert.deepEqual(registered.body, { id });
  const event = { multisig, index: "18446744073709551615", eventId: "offline-new", type: "proposal.new" as const,
    body: "Confidential membership update" };
  assert.equal(runtime.publish(event), true);
  assert.equal(runtime.publish(event), false);
  assert.deepEqual(await runtime.notifier.flush(), { delivered: 1, failed: 0 });
  assert.deepEqual(sent, [{
    aps: { alert: { title: "OpenSquadron", body: "Open the app to review an update." } },
    osq: { type: event.type, multisig, index: event.index },
  }]);
  canRead = false;
  assert.equal((await call(socketPath, "/v1/devices/" + id, "DELETE", undefined, stranger.token)).status, 404);
  assert.equal((await call(socketPath, "/v1/devices/" + id, "DELETE", undefined, token)).status, 204);
  assert.equal(runtime.store.device(id), undefined);
  await server.close();
  assert.equal(closed, true);
});

test("private pairing needs authenticated bot delivery, code, consent and a member session, and remains removable when disabled", async t => {
  const dir = await directory(t), socketPath = join(dir, "http.sock");
  const DATABASE_PATH = join(dir, "server.sqlite");
  const multisig = Keypair.generate().publicKey.toBase58();
  const path = "/v1/notify/telegram", events = ["proposal.new", "proposal.approved"];
  const options = { socketPath, routesDirectory: join(dir, "routes"), notifications: { rpc: localRpc(makeSvm()) },
    readMember: member, fetcher: async () => assert.fail("Pairing must never issue a network call") };
  let server = await startServer(config({ ...enabledEnv, DATABASE_PATH }), options);
  t.after(() => server.close());
  await server.notifications.runtime!.watcher.drain();
  assert.deepEqual((await call(socketPath, path + "/availability")).body, { available: true, username: bot.pairing.username });
  const { token, address: wallet } = await signedSession(socketPath);
  const start = await call(socketPath, path + "/link", "POST", { multisig, events }, token);
  assert.equal(start.status, 201);
  const { ticket } = start.body as { ticket: string };
  const update = { update_id: 1, message: { text: "/start " + ticket, date: Math.floor(Date.now() / 1000),
    chat: { type: "private", id: 12345 }, from: { id: 12345, is_bot: false } } };
  assert.equal((await call(socketPath, path + "/webhook", "POST", update)).status, 404);
  const reply = await call(socketPath, path + "/webhook", "POST", update, undefined, bot.pairing.webhookSecret);
  assert.equal(reply.status, 200);
  const code = /code (\d{8})/.exec((reply.body as { text: string }).text)?.[1];
  assert.ok(code);
  assert.equal((await call(socketPath, path + "/verify", "POST", { multisig, ticket, code }, token)).status, 200);
  const inspect = async () => (await call(socketPath, path + "?multisig=" + multisig, "GET", undefined, token)).body;
  assert.deepEqual(await inspect(), { available: true, username: bot.pairing.username,
    wallet, multisig, linked: false, registered: false, events: [] });
  assert.equal((await call(socketPath, path + "/confirm", "POST", { multisig, ticket, events, consent: true }, token)).status, 201);
  assert.deepEqual(await inspect(), { available: true, username: bot.pairing.username,
    wallet, multisig, linked: true, registered: true, events });
  await server.close();

  // A token alone must never reactivate private alerts or expose a chat identifier.
  server = await startServer(config({ ...independent, TELEGRAM_BOT_TOKEN: bot.config.botToken, DATABASE_PATH }),
    { ...options, readMember: async () => null });
  assert.equal(server.notifications.runtime, undefined);
  assert.deepEqual((await call(socketPath, path + "/availability")).body, { available: false });
  assert.deepEqual(await inspect(), { available: false, wallet, multisig, linked: false, registered: true, events: [] });
  assert.equal((await call(socketPath, path, "DELETE", { multisig }, token)).status, 204);
  assert.deepEqual(await inspect(), { available: false, wallet, multisig, linked: false, registered: false, events: [] });
});

test("an offboarded wallet can recover only its own lost Firebase registration after all senders are disabled", async t => {
  const dir = await directory(t), socketPath = join(dir, "http.sock");
  const DATABASE_PATH = join(dir, "server.sqlite");
  const options = { socketPath, routesDirectory: join(dir, "routes"), readMember: member,
    notifications: { rpc: localRpc(makeSvm()) }, fetcher: async () => assert.fail("Recovery requires no provider call") };
  let server = await startServer(config({ ...independent, DATABASE_PATH, FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) }), options);
  t.after(() => server.close());
  const runtime = server.notifications.runtime!;
  await runtime.watcher.drain();
  const wallet = await signedSession(socketPath), other = await signedSession(socketPath);
  const multisig = Keypair.generate().publicKey.toBase58();
  const target = randomBytes(32).toString("base64url");
  const body = { multisig, channel: "fcm", target, events: ["proposal.new"] };
  const registered = await call(socketPath, "/v1/devices", "POST", body, wallet.token);
  assert.equal(registered.status, 201);
  const id = (registered.body as { id: string }).id;
  assert.equal(runtime.store.device(id)?.binding?.scope, fcmScope(account.project_id));
  assert.equal(runtime.publish({ type: "proposal.new", multisig, eventId: "pending-before-offboarding", index: "5" }), true);
  await server.close();
  server = await startServer(config({ DATABASE_PATH }), { ...options, readMember: async () => null });
  assert.equal(server.notifications.runtime, undefined);
  const store = new NotificationStore(server.core.store.db);
  const revoke = (token: string) => call(socketPath, "/v1/devices/revoke", "POST",
    { multisig, channel: "fcm", targetSha256: createHash("sha256").update(target, "utf8").digest("hex") }, token);
  assert.equal((await revoke(other.token)).status, 204);
  assert.ok(store.device(id));
  assert.equal(store.pending(Date.now(), 10).length, 1);
  assert.equal((await revoke(wallet.token)).status, 204);
  assert.equal(store.device(id), undefined);
  assert.equal(store.pending(Date.now(), 10).length, 0);
  assert.equal((await revoke(wallet.token)).status, 204);
});
