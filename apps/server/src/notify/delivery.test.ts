import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createApnsProvider } from "../notify-apns/index.ts";
import type { Post, Response as AppleResponse } from "../notify-apns/transport.ts";
import { Store } from "../core/store.ts";
import { createSinkFactory, notificationMessage, NotificationStore, Notifier } from "./index.ts";
import { fakeTelegram } from "./fakeTelegram.spec.ts";

const webOrigin = "https://treasury.invalid";
const owner = "So11111111111111111111111111111111111111112";
const multisig = "11111111111111111111111111111111";
const instant = 1_800_000_000_000;
const accepted = async () => true;
const event = () => notificationMessage({ type: "proposal.new", multisig,
  eventId: "created", index: "3", body: "private message content", webOrigin });

function fixture(t: TestContext, environment: "sandbox" | "production" = "sandbox") {
  const core = new Store(":memory:");
  const store = new NotificationStore(core.db);
  let time = instant;
  let response: AppleResponse = { status: 200 };
  const requests: Post[] = [];
  const apns = createApnsProvider({ keyId: "EXAMPLE001", teamId: "EXAMPLE002", environment, topic: "invalid.example.app",
    signingKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey }, {
    now: () => time, driver: { async send(request) { requests.push(request); return response; }, close() {} },
  });
  t.after(() => { apns.close(); core.close(); });
  const target = randomBytes(24).toString("hex");
  const register = (scope = apns.scope) => store.register(owner, {
    channel: "apns", target, multisig, events: ["proposal.new"],
  }, { scope, registeredAt: time });
  function enqueue() {
    const item = event();
    return store.transaction(() => store.enqueue(item.notification, item.payload, time));
  }
  const create = (check = accepted) => new Notifier(store, createSinkFactory({ apns }), () => time, check);
  return { core, store, register, enqueue, create, apns, requests, now: () => time, advance: (ms: number) => { time += ms; },
    respond: (value: AppleResponse) => { response = value; } };
}

test("a bound Apple delivery retries on its original schedule with collapse ID intact and no double send", async t => {
  const f = fixture(t);
  f.register();
  f.respond({ status: 503 });
  assert.equal(f.enqueue(), true);
  assert.equal(f.enqueue(), false);
  assert.deepEqual(await f.create().flush(), { delivered: 0, failed: 1 });
  f.advance(899_999);
  assert.equal((await f.create().flush()).delivered, 0);
  f.advance(1);
  f.respond({ status: 200 });
  const restarted = new NotificationStore(f.core.db);
  const sender = new Notifier(restarted, createSinkFactory({ apns: f.apns }), f.now, accepted);
  await Promise.all([sender.flush(), f.create().flush()]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0]!.collapse, f.requests[1]!.collapse);
  assert.equal(f.requests[0]!.expiration, f.requests[1]!.expiration);
  assert.ok(!f.requests[0]!.body.includes("private message"));
  assert.equal((await sender.flush()).delivered, 0);
});

test("a token in the other environment, a legacy chat and an expired request cannot leave the queue", async t => {
  const f = fixture(t), prod = fixture(t, "production");
  f.register(prod.apns.scope);
  f.store.register(owner, { channel: "telegram", target: "10001", events: ["proposal.new"], multisig });
  f.enqueue();
  let sends = 0;
  const n = new Notifier(f.store, createSinkFactory({ apns: f.apns, telegram: fakeTelegram().config, webOrigin,
    fetcher: async () => { sends++; return Response.json({ ok: true }); } }), f.now, accepted);
  assert.equal((await n.flush()).failed, 2);
  assert.equal(sends, 0);
  assert.equal(f.requests.length, 0);
  prod.register(); prod.enqueue(); prod.advance(3_600_000);
  assert.equal((await prod.create().flush()).delivered, 0);
  assert.equal(prod.requests.length, 0);
  assert.equal(prod.store.pending(prod.now(), 10).length, 0);
});

test("Apple 410 retires a matching token without removing a later registration", async t => {
  const f = fixture(t);
  const { id } = f.register();
  f.enqueue(); f.respond({ status: 410, timestamp: instant });
  await f.create().flush();
  assert.equal(f.store.device(id), undefined);
  const newer = fixture(t);
  const first = newer.register();
  newer.enqueue();
  newer.respond({ status: 410, timestamp: instant });
  await newer.create(async () => {
    newer.advance(100);
    assert.equal(newer.register().id, first.id);
    return true;
  }).flush();
  assert.equal(newer.store.device(first.id)?.binding?.registeredAt, instant + 100);
});

test("revocation during membership lookup removes a pending claim before any send", async t => {
  const f = fixture(t);
  const { id } = f.register();
  f.enqueue();
  const deferred = Promise.withResolvers<boolean>();
  const pending = f.create(() => deferred.promise).flush();
  f.store.remove(id, owner);
  deferred.resolve(true);
  await pending;
  assert.equal(f.requests.length, 0);
});

test("unknown membership retries privately, confirmed removal stops future alerts", async t => {
  const f = fixture(t);
  const { id } = f.register();
  f.enqueue();
  assert.equal((await f.create(async () => { throw new Error("offline"); }).flush()).failed, 1);
  assert.ok(f.store.device(id));
  f.advance(1000);
  await f.create(async () => false).flush();
  assert.equal(f.store.device(id), undefined);
  assert.equal(f.requests.length, 0);
});

test("a declined Telegram destination is retired and a changed origin is never followed", async t => {
  const f = fixture(t);
  const bot = fakeTelegram();
  const { id } = f.store.register(owner, { channel: "telegram", events: ["proposal.new"], multisig, target: "10001" },
    { scope: bot.binding.scope, registeredAt: f.now() });
  const device = f.store.device(id)!;
  let sends = 0;
  const sinks = createSinkFactory({ telegram: bot.config, webOrigin, now: f.now,
    fetcher: async () => { sends++; return new Response("", { status: 403 }); } });
  const message = event();
  assert.equal((await sinks(device, message.payload)!.send({ ...message.notification,
    link: "https://unrelated.invalid/" })).delivered, false);
  assert.equal(sends, 0);
  f.enqueue();
  await new Notifier(f.store, sinks, f.now, accepted).flush();
  assert.equal(sends, 1);
  assert.equal(f.store.device(id), undefined);
});
