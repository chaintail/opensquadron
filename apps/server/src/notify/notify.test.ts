import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Keypair } from "@solana/web3.js";
import { NotificationSchema, PUSH_TYPES, PushPayloadSchema } from "@opensquadron/contracts";
import { createApp, loadConfig } from "../core/index.ts";
import { Store } from "../core/store.ts";
import { Notifier, NotificationStore, createSinkFactory, fcmScope, notificationMessage, webhookUrl } from "./index.ts";
import type { Device } from "./index.ts";
import { fakeTelegram } from "./fakeTelegram.spec.ts";

const multisig = "11111111111111111111111111111111";
const owner = "So11111111111111111111111111111111111111112";
const webOrigin = "https://treasury.example";
const message = () => notificationMessage({ type: "proposal.new", multisig, index: "9007199254740993", eventId: "lifecycle", webOrigin });
const device = (channel: Device["channel"], target = "12345"): Device => ({ id: "device-1", owner, multisig, channel, target, events: ["proposal.new"] });
const firebase = { ...device("fcm"), binding: { scope: fcmScope("treasury-test"), registeredAt: 1 } };

test("all push types use contract payloads and shared wording; external events have stable separate identities", () => {
  for (const type of PUSH_TYPES) {
    const a = notificationMessage({ type, multisig, market: "SOL-USD", index: "9007199254740993", eventId: "event-a", webOrigin });
    NotificationSchema.parse(a.notification); PushPayloadSchema.strict().parse(a.payload);
    assert.equal(a.payload.title.includes("{"), false);
    assert.equal(a.notification.dedupeKey, notificationMessage({ type, multisig, market: "SOL-USD", index: "9007199254740993", eventId: "event-a", webOrigin }).notification.dedupeKey);
    assert.notEqual(a.notification.dedupeKey, notificationMessage({ type, multisig, market: "SOL-USD", index: "9007199254740993", eventId: "event-b", webOrigin }).notification.dedupeKey);
  }
  const squadronOnly = notificationMessage({ type: "policy.breach", multisig, eventId: "breach-1", webOrigin });
  assert.equal(squadronOnly.payload.index, undefined);
  assert.equal(squadronOnly.notification.link, `${webOrigin}/s/${multisig}`);
  const customAudit = notificationMessage({
    type: "audit.verdict",
    multisig,
    index: "7",
    eventId: "audit:7",
    webOrigin,
    severity: "warn",
    body: "Review — Proposal #7\nFirst payment to a new recipient.",
  });
  assert.equal(customAudit.payload.body, "Review — Proposal #7\nFirst payment to a new recipient.");
  assert.equal(customAudit.notification.body, customAudit.payload.body);
  assert.equal(customAudit.notification.severity, "warn");
  assert.throws(() => notificationMessage({ type: "audit.verdict", multisig, index: "7", eventId: "audit:empty", webOrigin, body: "" }));
  assert.throws(() => notificationMessage({ type: "audit.verdict", multisig, index: "7", eventId: "audit:huge", webOrigin, body: "x".repeat(2001) }));
  assert.throws(() => notificationMessage({ type: "proposal.new", multisig, eventId: "", webOrigin }));
  assert.throws(() => notificationMessage({ type: "proposal.new", multisig, eventId: "1", webOrigin: "https://treasury.example/path" }));
});

test("signed webhook carries exact contract JSON and authenticates timestamp, identity and bytes", async () => {
  const { payload, notification } = message();
  const secret = "test-only-webhook-signing-material";
  let calls = 0;
  const sinks = createSinkFactory({ webhook: { origins: ["https://hooks.example"], secretFor: () => secret, now: () => 1_700_000_000_000 },
    fetcher: async (url, init) => {
      calls++; assert.equal(String(url), "https://hooks.example/receive");
      assert.equal(init!.redirect, "error");
      assert.ok(init!.signal);
      const body = init!.body as string;
      assert.deepEqual(PushPayloadSchema.strict().parse(JSON.parse(body)), payload);
      const headers = new Headers(init!.headers);
      const stamp = headers.get("X-OpenSquadron-Timestamp");
      const id = headers.get("X-OpenSquadron-Id");
      assert.equal(stamp, "1700000000"); assert.equal(id, notification.dedupeKey);
      const signature = createHmac("sha256", secret).update(`${stamp}.${id}.${body}`).digest("hex");
      assert.equal(headers.get("X-OpenSquadron-Signature"), `sha256=${signature}`);
      assert.notEqual(signature, createHmac("sha256", secret).update(`${stamp}.${id}.${body} `).digest("hex"));
      return new Response(null, { status: 204 });
    } });
  assert.deepEqual(await sinks(device("webhook", "https://hooks.example/receive"), payload)!.send(notification), { delivered: true });
  assert.equal(calls, 1);
  for (const target of ["http://hooks.example/a", "https://hooks.example.evil/a", "https://user@hooks.example/a", "https://hooks.example/a#frag", "https://127.0.0.1/a"]) {
    assert.throws(() => webhookUrl(target, ["https://hooks.example"]));
  }
});

test("HTTP success alone does not acknowledge a provider error; failures and redirects remain pending", async () => {
  const { payload, notification } = message();
  const telegram = fakeTelegram();
  const paired = { ...device("telegram"), binding: { scope: telegram.binding.scope, registeredAt: 1 } };
  const senders = { telegram: telegram.config, webOrigin, fcm: { projectId: "treasury-test", accessToken: async () => "test-token" } };
  for (const response of [Response.json({ ok: false }), new Response(null, { status: 503 }), Response.json({})]) {
    const sinks = createSinkFactory({ ...senders, fetcher: async () => response.clone() });
    assert.equal(sinks(device("telegram"), payload), undefined);
    assert.equal((await sinks(paired, payload)!.send(notification)).delivered, false);
    assert.equal((await sinks(firebase, payload)!.send(notification)).delivered, false);
  }
  const sinks = createSinkFactory({ ...senders, fetcher: async (_url, init) => {
    assert.equal(init!.redirect, "error"); throw new Error("redirect or timeout");
  } });
  await assert.rejects(sinks(paired, payload)!.send(notification));
  assert.equal(createSinkFactory({})(device("apns"), payload), undefined);
});

test("device filters, deletion and unsubscribe cancel queued retries; dedupe is per destination", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db);
  const registration = { multisig, channel: "telegram" as const, target: "12345", events: ["proposal.new" as const] };
  const first = store.register(owner, registration);
  assert.equal(store.register(owner, registration).id, first.id);
  assert.throws(() => store.register(multisig, registration), /TARGET_OWNED/);
  const second = store.register(owner, { ...registration, target: "54321", events: ["proposal.executed"] });
  const { notification, payload } = message();
  store.transaction(() => store.enqueue(notification, payload, 1000));
  assert.equal(store.pending(1000, 100).length, 1);
  assert.equal(store.transaction(() => store.enqueue(notification, payload, 1000)), false);
  assert.equal(store.remove(first.id, multisig), false);
  store.register(owner, { ...registration, events: [] });
  assert.equal(store.pending(1000, 100).length, 0);
  assert.equal(store.remove(second.id, owner), true);
  assert.deepEqual(store.squadrons(), []);
});

test("delivery claims expire after a crash and failures do not block a different channel", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db);
  for (const channel of ["telegram", "fcm"] as const) store.register(owner, { multisig, channel, target: "12345", events: ["proposal.new"] });
  const { notification, payload } = message();
  store.transaction(() => store.enqueue(notification, payload, 1000));
  const pending = store.pending(1000, 100);
  assert.ok(store.claim(pending[0]!, 1000));
  let now = 1000;
  const notifier = new Notifier(store, d => ({ channel: d.channel, async send() {
    if (d.channel === "fcm") throw new Error("temporary error");
    return { delivered: true };
  } }), () => now);
  assert.deepEqual(await notifier.flush(), { delivered: 0, failed: 1 });
  now = 61_000;
  assert.deepEqual(await notifier.flush(), { delivered: 1, failed: 1 });
});

async function routerFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "srv05-router-"));
  const routesDirectory = join(dir, "routes");
  mkdirSync(join(routesDirectory, "devices"), { recursive: true });
  writeFileSync(join(routesDirectory, "devices", "index.ts"), `
    import { createDeviceRouter, NotificationStore } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    export const createRouter = core => createDeviceRouter(core, new NotificationStore(core.store.db), {
      channels: ["telegram", "fcm", "webhook"], webhookOrigins: ["https://hooks.example"],
      fcmScope: ${JSON.stringify(firebase.binding.scope)}
    });
  `);
  let member = true;
  const wallet = Keypair.generate().publicKey.toBase58();
  const config = loadConfig({ PORT: "38001", DATABASE_PATH: ":memory:", SIWS_ORIGIN: webOrigin });
  const runtime = await createApp(config, { routesDirectory, now: () => 1000,
    readMember: async (_multisig, key) => member ? { key, initiate: true, vote: true, execute: true } : null });
  const session = runtime.core.store.issueSession(wallet, "nonce-owner", 100_000, 100_000)!;
  const other = runtime.core.store.issueSession(owner, "nonce-other", 100_000, 100_000)!;
  const server = createServer(runtime.app);
  const socketPath = join(dir, "http.sock");
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  return { session, other, wallet, store: new NotificationStore(runtime.core.store.db), revoke() { member = false; },
    call(method: string, path: string, body?: unknown, token = session.token): Promise<{ status: number; body: unknown }> {
      return new Promise((resolve, reject) => {
        const req = request({ socketPath, method, path, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, res => {
          let text = ""; res.setEncoding("utf8"); res.on("data", data => { text += data; });
          res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined }));
        });
        req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    } };
}

test("device routes enforce session, current membership and registration ownership through core router discovery", async t => {
  const f = await routerFixture(t);
  const registration = { multisig, channel: "fcm", target: "12345", events: ["proposal.new"] };
  assert.equal((await f.call("POST", "/v1/devices", { ...registration, channel: "telegram" })).status, 400);
  assert.equal((await f.call("POST", "/v1/devices", registration, "invalid")).status, 401);
  const registered = await f.call("POST", "/v1/devices", registration);
  assert.equal(registered.status, 201);
  const id = (registered.body as { id: string }).id;
  assert.equal((await f.call("POST", "/v1/devices", registration, f.other.token)).status, 409);
  assert.equal((await f.call("DELETE", `/v1/devices/${id}`, undefined, f.other.token)).status, 404);
  assert.equal((await f.call("POST", "/v1/devices", { ...registration, channel: "apns" })).status, 400);
  assert.equal((await f.call("POST", "/v1/devices", { ...registration, channel: "webhook", target: "http://127.0.0.1/private" })).status, 400);
  assert.equal((await f.call("POST", "/v1/devices", { ...registration, events: ["not-an-event"] })).status, 400);
  const hook = await f.call("POST", "/v1/devices", { ...registration, channel: "webhook", target: "https://hooks.example/approved" });
  assert.equal(hook.status, 201);
  f.revoke();
  assert.equal((await f.call("POST", "/v1/devices", registration)).status, 403);
  assert.equal((await f.call("DELETE", `/v1/devices/${(hook.body as { id: string }).id}`)).status, 403);
  assert.equal((await f.call("DELETE", `/v1/devices/${id}`)).status, 204);
});

test("removing a registration returns the contract status and leaves no delivery target", async t => {
  const f = await routerFixture(t);
  const registered = await f.call("POST", "/v1/devices", { multisig, channel: "fcm", target: "test-token", events: ["proposal.new"] });
  const id = (registered.body as { id: string }).id;
  assert.equal((await f.call("DELETE", `/v1/devices/${id}`)).status, 204);
  assert.equal((await f.call("DELETE", `/v1/devices/${id}`)).status, 404);
});

for (const channel of ["apns", "fcm"] as const) {
  test(`${channel} recovery after a lost response only removes the owner's exact target, including after offboarding`, async t => {
    const f = await routerFixture(t);
    const target = channel === "apns" ? randomBytes(24).toString("hex") : randomBytes(48).toString("base64url") + ":Ab";
    const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    const path = "/v1/devices/revoke";
    const body = { multisig, channel, targetSha256: digest(target) };
    const elsewhere = Keypair.generate().publicKey.toBase58();
    const registration = { multisig, channel, target, events: ["proposal.new" as const] };
    const original = f.store.register(f.wallet, registration);
    const rotated = f.store.register(f.wallet, { ...registration, target: randomBytes(24).toString("hex") });
    const second = f.store.register(f.wallet, { ...registration, multisig: elsewhere });
    const anotherChannel = f.store.register(f.wallet, { ...registration, channel: channel === "apns" ? "fcm" : "apns" });
    const stranger = f.store.register(owner, { ...registration, target: "00" + target });
    const event = notificationMessage({ type: "proposal.new", eventId: "recover", index: "12", webOrigin, multisig });
    f.store.enqueue(event.notification, event.payload, 1000);
    assert.equal(f.store.pending(1000, 10).length, 4);
    f.revoke();
    assert.equal((await f.call("POST", path, body, "invalid")).status, 401);
    for (const invalid of [
      { ...body, channel: "telegram" }, { ...body, targetSha256: "A".repeat(64) }, { ...body, owner },
      { ...body, target }, { ...body, targetSha256: "0".repeat(63) }, { ...body, multisig: "invalid" },
    ]) assert.equal((await f.call("POST", path, invalid)).status, 400);
    const noDisclosure = { status: 204, body: undefined };
    assert.deepEqual(await f.call("POST", path, body, f.other.token), noDisclosure);
    assert.deepEqual(await f.call("POST", path, { ...body, targetSha256: digest("00" + target) }), noDisclosure);
    assert.deepEqual(await f.call("POST", path, { ...body, targetSha256: digest("unrelated") }), noDisclosure);
    assert.ok(f.store.device(original.id));
    assert.deepEqual(await f.call("POST", path, body), noDisclosure);
    assert.equal(f.store.device(original.id), undefined);
    assert.equal(f.store.pending(1000, 10).length, 3);
    assert.deepEqual(await f.call("POST", path, body), noDisclosure);
    for (const keep of [rotated, anotherChannel, second, stranger]) assert.ok(f.store.device(keep.id));
  });
}

test("all Firebase events are data-only, with exact identifiers, no public copy and bounded lifetime", async () => {
  const posts: unknown[] = [];
  const now = 100_000;
  const fcm = { projectId: "treasury-test", accessToken: async () => "offline-only" };
  const sinks = createSinkFactory({ fcm, now: () => now, fetcher: async (_url, init) => {
    posts.push(JSON.parse(String(init?.body)));
    return Response.json({ name: "projects/treasury-test/messages/1" });
  } });
  for (const type of PUSH_TYPES) {
    for (const index of [undefined, "18446744073709551615"]) {
      const event = notificationMessage({ type, multisig, index, market: "SOL-USD", eventId: "private-" + type,
        body: "Private member details", webOrigin });
      assert.equal(sinks(device("fcm"), event.payload), undefined);
      assert.equal(sinks({ ...firebase, binding: { scope: fcmScope("different-project"), registeredAt: 1 } }, event.payload), undefined);
      assert.deepEqual(await sinks(firebase, event.payload, now - 20_000)!.send(event.notification), { delivered: true });
      assert.deepEqual(posts.pop(), { message: { token: firebase.target,
        data: { type, multisig, ...(index === undefined ? {} : { index }) }, android: { ttl: "3580s" } } });
    }
  }
  const { notification, payload } = message();
  assert.deepEqual(await sinks(firebase, payload, now - 3_600_000)!.send(notification), { delivered: false, action: "drop" });
  assert.equal(posts.length, 0);
});

test("Firebase retires only confirmed unregistered instances and honors provider delays", async () => {
  const { payload, notification } = message();
  const outcome = (reply: Response) => createSinkFactory({
    fcm: { projectId: "treasury-test", accessToken: async () => "offline-only" },
    now: () => 100, fetcher: async () => reply,
  })(firebase, payload, 100)!.send(notification);
  assert.deepEqual(await outcome(Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 })),
    { delivered: false, action: "retire", invalidatedAt: 100 });
  assert.deepEqual(await outcome(new Response(null, { status: 404 })), { delivered: false });
  assert.deepEqual(await outcome(new Response(null, { status: 429, headers: { "Retry-After": "123" } })),
    { delivered: false, action: "retry", retryAfterMs: 123_000 });
});

test("Firebase suppresses delivery when the owner revokes while OAuth refresh is pending", async t => {
  const core = new Store(":memory:");
  t.after(() => core.close());
  const store = new NotificationStore(core.db);
  const { id } = store.register(owner, device("fcm"), firebase.binding);
  const { payload, notification } = message();
  store.enqueue(notification, payload, 10);
  let sent = 0, refreshed = 0;
  const sink = createSinkFactory({
    now: () => 10, fetcher: async () => { sent++; return Response.json({}); },
    fcm: { projectId: "treasury-test", accessToken: async () => {
      refreshed++;
      store.remove(id, owner);
      return "offline-only";
    } },
  });
  await new Notifier(store, sink, () => 10, async () => true).flush();
  assert.equal(refreshed, 1);
  assert.equal(sent, 0);
  assert.equal(store.device(id), undefined);
});
