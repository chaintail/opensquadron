/**
 * Gap #11: Real-transport end-to-end notification pipeline test (Watcher -> Telegram / FCM / APNs).
 *
 * Boots the real server (`startServer` + `WatcherRuntime` + real `createSinkFactory` + real APNs
 * HTTP/2 `transport`) against two loopback LiteSVM RPC servers and three real local loopback
 * transport servers:
 *   1. HTTP Telegram Bot API server
 *   2. HTTP FCM OAuth + FCM v1 send server (returns 503 + Retry-After on attempt 1, 200 on attempt 2)
 *   3. TLSv1.2 HTTP/2 APNs server with a self-signed localhost certificate
 *
 * Registers all three channels via the real HTTP API, creates a Squads v4 proposal on LiteSVM,
 * restarts the server on the same on-disk SQLite DB, and verifies Telegram + APNs deliver exactly
 * once (no duplicate on restart) while FCM retries and succeeds on attempt 2.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, verify as cryptoVerify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { connect as h2Connect, createSecureServer as createH2SecureServer } from "node:http2";
import type { Http2SecureServer, IncomingHttpHeaders } from "node:http2";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import { transport as createApnsTransport } from "../notify-apns/transport.ts";
import { fakeTelegram } from "../notify/fakeTelegram.spec.ts";
import { encodeBase58 } from "./base58.ts";
import { loadConfig, startServer } from "./index.ts";
import { startLoopbackLiteSvmRpc } from "./testsupport/litesvm-rpc.ts";

const WEB_ORIGIN = "https://treasury.example";

async function freePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr === "object");
  probe.close();
  await once(probe, "close");
  return addr.port;
}

function readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function makeWallet() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  return {
    keypair,
    address: keypair.publicKey.toBase58(),
    signMessage(message: string): string {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
  };
}

function generateLocalhostTlsCert(dir: string): { key: Buffer; cert: Buffer } {
  const keyPath = join(dir, "apns-localhost.key");
  const certPath = join(dir, "apns-localhost.crt");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-days", "1",
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

test("Gap #11: real Telegram HTTP, FCM OAuth+HTTP (503 retry), and TLS HTTP/2 APNs deliver across server restart without duplicates", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gap11-notify-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "opensquadron.sqlite");

  // 1. Credentials for all three channels (all throwaway per-test keys).
  const bot = fakeTelegram();
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const fcmProjectId = "treasury-e2e";
  const fcmAccount = {
    project_id: fcmProjectId,
    client_email: "server@treasury-e2e.iam.gserviceaccount.com",
    private_key: rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  const apnsKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const apnsTopic = "test.example.OpenSquadron";
  const apnsEnv = {
    APNS_TEAM_ID: "A123456789",
    APNS_KEY_ID: "B123456789",
    APNS_TOPIC: apnsTopic,
    APNS_ENVIRONMENT: "sandbox",
    APNS_PRIVATE_KEY_BASE64: Buffer.from(apnsKeyPair.privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64"),
  };

  const fcmDeviceToken = randomBytes(32).toString("base64url");
  const apnsDeviceToken = randomBytes(32).toString("hex");
  const telegramChatId = 777_888;

  // 2. Start real loopback Telegram Bot API HTTP server.
  const telegramCalls: { url: string; body: Record<string, any> }[] = [];
  const telegramServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void readHttpBody(req).then((raw) => {
      const body = JSON.parse(raw) as Record<string, any>;
      telegramCalls.push({ url: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { message_id: telegramCalls.length } }));
    });
  });
  telegramServer.listen(0, "127.0.0.1");
  await once(telegramServer, "listening");
  const telegramPort = (telegramServer.address() as { port: number }).port;
  t.after(() => closeHttpServer(telegramServer));

  // 3. Start real loopback FCM OAuth + send HTTP server (503 on attempt 1, 200 on attempt 2).
  let fcmOAuthCalls = 0;
  let currentFcmToken = "";
  const fcmSendCalls: { auth: string | undefined; body: Record<string, any>; status: number }[] = [];
  const fcmServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void readHttpBody(req).then((raw) => {
      if (req.url === "/token") {
        const params = new URLSearchParams(raw);
        assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        const assertion = params.get("assertion") ?? "";
        const [hdr, payloadB64, sigB64] = assertion.split(".");
        assert.ok(hdr && payloadB64 && sigB64);
        assert.equal(
          cryptoVerify("RSA-SHA256", Buffer.from(`${hdr}.${payloadB64}`), rsa.publicKey, Buffer.from(sigB64, "base64url")),
          true,
          "FCM OAuth JWT assertion must verify against service account RSA public key",
        );
        const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as { iss: string };
        assert.equal(claims.iss, fcmAccount.client_email);
        fcmOAuthCalls += 1;
        currentFcmToken = `loopback-fcm-bearer-${fcmOAuthCalls}-${randomBytes(8).toString("hex")}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: currentFcmToken, expires_in: 3600, token_type: "Bearer" }));
        return;
      }
      if (req.url === `/v1/projects/${fcmProjectId}/messages:send`) {
        const auth = req.headers.authorization;
        assert.equal(auth, `Bearer ${currentFcmToken}`);
        const body = JSON.parse(raw) as Record<string, any>;
        const attempt = fcmSendCalls.length + 1;
        if (attempt === 1) {
          fcmSendCalls.push({ auth, body, status: 503 });
          res.writeHead(503, { "content-type": "application/json", "retry-after": "60" });
          res.end(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "try again" } }));
          return;
        }
        fcmSendCalls.push({ auth, body, status: 200 });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: `projects/${fcmProjectId}/messages/delivered-${attempt}` }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  fcmServer.listen(0, "127.0.0.1");
  await once(fcmServer, "listening");
  const fcmPort = (fcmServer.address() as { port: number }).port;
  t.after(() => closeHttpServer(fcmServer));

  // 4. Start real loopback TLSv1.2 HTTP/2 APNs server with self-signed localhost certificate.
  const tlsCreds = generateLocalhostTlsCert(dir);
  const apnsCalls: { headers: IncomingHttpHeaders; body: Record<string, any> }[] = [];
  const apnsServer: Http2SecureServer = createH2SecureServer({ key: tlsCreds.key, cert: tlsCreds.cert });
  apnsServer.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
      // Verify real ES256 P1363 JWT bearer header signed by APNs key.
      const authHeader = String(headers.authorization ?? "");
      assert.ok(authHeader.startsWith("bearer "), `Expected APNs bearer header, got ${authHeader}`);
      const jwtParts = authHeader.slice("bearer ".length).split(".");
      assert.equal(jwtParts.length, 3);
      const validJwt = cryptoVerify(
        "sha256",
        Buffer.from(`${jwtParts[0]}.${jwtParts[1]}`),
        { key: createPublicKey(apnsKeyPair.privateKey), dsaEncoding: "ieee-p1363" },
        Buffer.from(jwtParts[2]!, "base64url"),
      );
      assert.equal(validJwt, true, "APNs JWT bearer must verify with ES256 P1363");
      apnsCalls.push({ headers, body });
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  apnsServer.listen(0, "127.0.0.1");
  await once(apnsServer, "listening");
  const apnsPort = (apnsServer.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>((resolve) => apnsServer.close(() => resolve()));
  });

  // 5. Start loopback LiteSVM dual-RPC server with a Squads v4 multisig.
  const member = makeWallet();
  const svm = makeSvm();
  svm.airdrop(member.keypair.publicKey, 2_000_000_000n);
  const squad = setupMultisig(svm, { member: member.keypair, threshold: 1, timeLock: 60 });
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const multisigAddr = squad.multisigPda.toBase58();

  const rpc = await startLoopbackLiteSvmRpc(svm);
  t.after(() => rpc.close());

  // Rewrites only provider hostnames to our real local loopback HTTP servers; delegates all I/O to real fetch.
  const loopbackFetcher: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "api.telegram.org") {
      return globalThis.fetch(`http://127.0.0.1:${telegramPort}${parsed.pathname}${parsed.search}`, init);
    }
    if (parsed.hostname === "oauth2.googleapis.com" || parsed.hostname === "fcm.googleapis.com") {
      return globalThis.fetch(`http://127.0.0.1:${fcmPort}${parsed.pathname}${parsed.search}`, init);
    }
    return globalThis.fetch(input, init);
  };

  let clock = Date.now();
  const makeConfig = (port: number) => loadConfig({
    HOST: "127.0.0.1",
    PORT: String(port),
    DATABASE_PATH: dbPath,
    SIWS_ORIGIN: WEB_ORIGIN,
    HELIUS_RPC_URL: rpc.primaryUrl,
    ORBITFLARE_RPC_URL: rpc.secondaryUrl,
    RPC_URL: rpc.primaryUrl,
    WATCHER_POLL_INTERVAL_MS: "600000",
    TELEGRAM_BOT_TOKEN: bot.config.botToken,
    TELEGRAM_BOT_USERNAME: bot.pairing.username,
    TELEGRAM_WEBHOOK_SECRET: bot.pairing.webhookSecret,
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(fcmAccount),
    ...apnsEnv,
  });

  const makeApnsDriver = () => createApnsTransport("sandbox", (_origin, opts) => {
    assert.equal(opts.minVersion, "TLSv1.2");
    assert.equal(opts.rejectUnauthorized, true);
    return h2Connect(`https://127.0.0.1:${apnsPort}`, { ...opts, ca: tlsCreds.cert });
  });

  // ==================== BOOT #1 ====================
  const port1 = await freePort();
  const baseUrl1 = `http://127.0.0.1:${port1}`;
  let server = await startServer(makeConfig(port1), {
    fetcher: loopbackFetcher,
    now: () => clock,
    notifications: { apnsDriver: makeApnsDriver() },
  });
  t.after(async () => { await server.close(); });
  await server.notifications.runtime!.watcher.drain();

  // Sign in via real SIWS endpoint (membership verified against loopback LiteSVM).
  const siwsMessage = [
    "treasury.example wants you to sign in with your Solana account:",
    member.address,
    "",
    "Sign in to OpenSquadron for this tab.",
    "",
    `URI: ${WEB_ORIGIN}/`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${randomBytes(16).toString("hex")}`,
    `Issued At: ${new Date(clock).toISOString()}`,
    `Expiration Time: ${new Date(clock + 600_000).toISOString()}`,
  ].join("\n");
  const sessionRes = await fetch(`${baseUrl1}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: member.address, message: siwsMessage, signature: member.signMessage(siwsMessage) }),
  });
  assert.equal(sessionRes.status, 200, await sessionRes.clone().text());
  const { token: sessionToken } = await sessionRes.json() as { token: string };
  const authHeaders = { "content-type": "application/json", authorization: `Bearer ${sessionToken}` };

  // Register Channel 1: Telegram via real 4-step pairing HTTP API.
  const linkRes = await fetch(`${baseUrl1}/v1/notify/telegram/link`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ multisig: multisigAddr, events: ["proposal.new"] }),
  });
  assert.equal(linkRes.status, 201, await linkRes.clone().text());
  const { ticket } = await linkRes.json() as { ticket: string };

  const webhookRes = await fetch(`${baseUrl1}/v1/notify/telegram/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": bot.pairing.webhookSecret },
    body: JSON.stringify({
      update_id: 1001,
      message: {
        text: `/start ${ticket}`,
        date: Math.floor(clock / 1000),
        chat: { type: "private", id: telegramChatId },
        from: { id: telegramChatId, is_bot: false },
      },
    }),
  });
  assert.equal(webhookRes.status, 200, await webhookRes.clone().text());
  const webhookBody = await webhookRes.json() as { text: string };
  const otpCode = /code (\d{8})/.exec(webhookBody.text)?.[1];
  assert.ok(otpCode, `Expected 8-digit OTP in webhook reply: ${webhookBody.text}`);

  const verifyRes = await fetch(`${baseUrl1}/v1/notify/telegram/verify`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ multisig: multisigAddr, ticket, code: otpCode }),
  });
  assert.equal(verifyRes.status, 200, await verifyRes.clone().text());

  const confirmRes = await fetch(`${baseUrl1}/v1/notify/telegram/confirm`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ multisig: multisigAddr, ticket, events: ["proposal.new"], consent: true }),
  });
  assert.equal(confirmRes.status, 201, await confirmRes.clone().text());

  // Register Channel 2: FCM via POST /v1/devices.
  const fcmReg = await fetch(`${baseUrl1}/v1/devices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ multisig: multisigAddr, channel: "fcm", target: fcmDeviceToken, events: ["proposal.new"] }),
  });
  assert.equal(fcmReg.status, 201, await fcmReg.clone().text());

  // Register Channel 3: APNs via POST /v1/devices.
  const apnsReg = await fetch(`${baseUrl1}/v1/devices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ multisig: multisigAddr, channel: "apns", target: apnsDeviceToken, events: ["proposal.new"] }),
  });
  assert.equal(apnsReg.status, 201, await apnsReg.clone().text());

  // Create a real Squads v4 proposal on LiteSVM.
  const recipient = Keypair.generate().publicKey;
  const createdTx = createVaultTransaction(svm, squad, [
    new TransactionInstruction({
      programId: SystemProgram.programId,
      data: systemTransferData(1_000_000n),
      keys: [
        { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
        { pubkey: recipient, isSigner: false, isWritable: true },
      ],
    }),
  ]);
  requireSuccess(propose(svm, squad, createdTx.idx));

  // Poll #1: Telegram & APNs succeed on attempt 1; FCM receives 503 with Retry-After: 60.
  clock += 1_000;
  const firstPoll = await server.notifications.runtime!.watcher.poll();
  assert.deepEqual(firstPoll, { squadrons: 1, proposals: 1, queued: 1, delivered: 2, failed: 1, errors: [] });

  assert.equal(telegramCalls.length, 1);
  assert.equal(telegramCalls[0]!.url, `/bot${bot.config.botToken}/sendMessage`);
  assert.equal(telegramCalls[0]!.body.chat_id, String(telegramChatId));
  assert.equal(telegramCalls[0]!.body.reply_markup.inline_keyboard[0][0].url, `${WEB_ORIGIN}/s/${multisigAddr}/proposals/1`);

  assert.equal(apnsCalls.length, 1);
  assert.equal(apnsCalls[0]!.headers[":method"], "POST");
  assert.equal(apnsCalls[0]!.headers[":path"], `/3/device/${apnsDeviceToken}`);
  assert.equal(apnsCalls[0]!.headers["apns-topic"], apnsTopic);
  assert.deepEqual(apnsCalls[0]!.body, {
    aps: { alert: { title: "OpenSquadron", body: "Open the app to review an update." } },
    osq: { type: "proposal.new", multisig: multisigAddr, index: "1" },
  });

  assert.equal(fcmOAuthCalls, 1);
  assert.equal(fcmSendCalls.length, 1);
  assert.equal(fcmSendCalls[0]!.status, 503);
  assert.deepEqual(fcmSendCalls[0]!.body.message.data, { type: "proposal.new", multisig: multisigAddr, index: "1" });

  // Close server #1 cleanly and restart on the exact same on-disk SQLite database.
  await server.close();

  // ==================== BOOT #2 (RESTART AFTER FCM 503) ====================
  clock += 61_000; // Past FCM's 60s Retry-After backoff, well inside 3600s delivery TTL.
  const port2 = await freePort();
  server = await startServer(makeConfig(port2), {
    fetcher: loopbackFetcher,
    now: () => clock,
    notifications: { apnsDriver: makeApnsDriver() },
  });
  await server.notifications.runtime!.watcher.drain();

  // Confirm Telegram and APNs were NOT resent on restart, and FCM retried & succeeded on attempt 2!
  assert.equal(telegramCalls.length, 1, "Telegram must be delivered exactly once across restart");
  assert.equal(apnsCalls.length, 1, "APNs must be delivered exactly once across restart");
  assert.equal(fcmOAuthCalls, 2, "Restarted server must acquire a fresh FCM OAuth access token");
  assert.equal(fcmSendCalls.length, 2, "FCM must retry once after restart");
  assert.equal(fcmSendCalls[1]!.status, 200);
  assert.deepEqual(fcmSendCalls[1]!.body.message.data, { type: "proposal.new", multisig: multisigAddr, index: "1" });

  // Repeat poll delivers nothing more and all 3 delivery records are permanently marked delivered.
  const repeatPoll = await server.notifications.runtime!.watcher.poll();
  assert.deepEqual(repeatPoll, { squadrons: 1, proposals: 1, queued: 0, delivered: 0, failed: 0, errors: [] });
  assert.equal(telegramCalls.length, 1);
  assert.equal(apnsCalls.length, 1);
  assert.equal(fcmSendCalls.length, 2);

  const deliveredCount = Number(server.core.store.db.prepare("SELECT COUNT(*) AS n FROM notify_deliveries WHERE delivered = 1").get()?.n);
  const pendingCount = Number(server.core.store.db.prepare("SELECT COUNT(*) AS n FROM notify_deliveries WHERE delivered = 0").get()?.n);
  assert.equal(deliveredCount, 3);
  assert.equal(pendingCount, 0);
});
