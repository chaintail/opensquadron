import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { createApp, loadConfig } from "../core/index.ts";
import { errorHandler, notFound } from "../core/errors.ts";
import { createDeviceRouter, NotificationStore, notificationMessage } from "./index.ts";
import { fakeTelegram } from "./fakeTelegram.spec.ts";

const webOrigin = "https://treasury.example";
const path = "/v1/notify/telegram";
const owner = "So11111111111111111111111111111111111111112";
const multisig = "11111111111111111111111111111111";
const events = ["proposal.new", "proposal.executed"];
const selection = { multisig, events };
const now = 1_800_000_000_000;
const target = 12345678;

async function setup(t: TestContext, disabled = false) {
  const dir = mkdtempSync(join(tmpdir(), "pairing-"));
  let time = now;
  let member = true;
  const token = fakeTelegram();
  const runtime = await createApp(loadConfig({ PORT: "38001", DATABASE_PATH: ":memory:", SIWS_ORIGIN: webOrigin }), {
    routesDirectory: join(dir, "empty"), now: () => time,
    readMember: async (_m, key) => member ? { key, initiate: true, vote: true, execute: true } : null,
  });
  const store = new NotificationStore(runtime.core.store.db);
  const router = createDeviceRouter(runtime.core, store, {
    channels: disabled ? [] : ["telegram"], telegram: token.binding, now: () => time,
  });
  const server = createServer(express().use(express.json()).use("/v1", router).use(notFound).use(errorHandler));
  const socketPath = join(dir, "test.sock");
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = (id: string, address = owner) => runtime.core.store.issueSession(address, id, time + 600_000, time + 600_000)!.token;
  const bearer = session("owner");
  const other = session("other", multisig);
  const again = session("new");
  interface Reply {
    status: number;
    data: { ticket: string; botUrl: string; text: string; method: string; linked: boolean; registered: boolean;
      username: string; wallet: string; available: boolean; events: string[]; expiresAt: number; error?: { code: string } };
    raw: string;
  }
  function call(method: string, route: string, body?: unknown, auth = bearer, secret?: string) {
    return new Promise<Reply>((resolve, reject) => {
      const req = request({ socketPath, method, path: route, headers: {
        "Content-Type": "application/json", ...(auth && { authorization: "Bearer " + auth }),
        ...(secret && { "X-Telegram-Bot-Api-Secret-Token": secret }),
        ...(body && typeof body === "object" ? { "Content-Length": Buffer.byteLength(JSON.stringify(body)) } : {}),
      } }, res => {
        let raw = "";
        res.setEncoding("utf8").on("data", s => { raw += s; });
        res.once("end", () => resolve({ status: res.statusCode!, raw, data: raw ? JSON.parse(raw) : {} }));
      });
      req.once("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const start = (auth = bearer) => call("POST", path + "/link", selection, auth);
  const status = (auth = bearer) => call("GET", path + "?multisig=" + multisig, undefined, auth);
  let serial = 0;
  function update(text: string) {
    return { update_id: ++serial, message: { text, date: Math.floor(time / 1000),
      chat: { id: target, type: "private" }, from: { id: target, is_bot: false } } };
  }
  const inbound = (body: unknown, secret = token.pairing.webhookSecret) => call("POST", path + "/webhook", body, "", secret);
  const code = async (ticket: string) => {
    const res = await inbound(update("/start " + ticket));
    assert.equal(res.status, 200);
    assert.equal(res.data.method, "sendMessage");
    return res.data.text.match(/\b\d{8}\b/)![0];
  };
  const verify = (ticket: string, code: string, auth = bearer) =>
    call("POST", path + "/verify", { ticket, code, multisig }, auth);
  const confirm = (ticket: string, fields: object = {}, auth = bearer) =>
    call("POST", path + "/confirm", { ...selection, consent: true, ticket, ...fields }, auth);
  async function verified(auth = bearer) {
    const { data: { ticket } } = await start(auth);
    assert.equal((await verify(ticket, await code(ticket), auth)).status, 200);
    return ticket;
  }
  return { store, time: () => time, advance: (ms: number) => { time += ms; }, loseMembership: () => { member = false; },
    call, start, status, update, inbound, code, verify, confirm, verified, other, again, bearer };
}

test("no browser request or Telegram link by itself can enroll a destination", async t => {
  const f = await setup(t);
  const info = await f.call("GET", path + "/availability", undefined, "");
  assert.deepEqual(info.data, { available: true, username: "OfflineFixtureBot" });
  assert.equal((await f.start("")).status, 401);
  assert.equal((await f.status("")).status, 401);
  for (const route of ["/v1/devices", path + "/link"]) {
    assert.equal((await f.call("POST", route, { ...selection, target: String(target), channel: "telegram" })).status, 400);
  }
  const start = await f.start();
  assert.equal(start.status, 201);
  assert.match(start.data.ticket, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(start.data.expiresAt, now + 300_000);
  assert.equal(start.data.botUrl, "https://t.me/OfflineFixtureBot?start=" + start.data.ticket);
  assert.equal(start.raw.includes('"code"'), false);
  assert.equal((await f.confirm(start.data.ticket)).status, 409);
  const delivered = await f.code(start.data.ticket);
  assert.equal((await f.status()).data.linked, false);
  assert.equal((await f.confirm(start.data.ticket)).status, 409);
  const verified = await f.verify(start.data.ticket, delivered);
  assert.equal(verified.status, 200);
  assert.ok(!verified.raw.includes(delivered) && !verified.raw.includes(String(target)));
  assert.equal((await f.status()).data.registered, false);
  assert.equal((await f.confirm(start.data.ticket, { consent: false })).status, 400);
  assert.equal((await f.confirm(start.data.ticket, { events: ["proposal.approved"] })).status, 409);
  const consent = await f.confirm(start.data.ticket);
  assert.equal(consent.status, 201);
  assert.deepEqual(consent.data.events, events);
  assert.equal(consent.data.wallet, owner);
  assert.equal(consent.data.linked, true);
  assert.ok(!consent.raw.includes(String(target)));
  assert.equal((await f.confirm(start.data.ticket)).status, 409);
});

test("unauthenticated, forwarded, stale and group Telegram updates are ignored before a code is issued", async t => {
  const f = await setup(t);
  const { data: { ticket } } = await f.start();
  const update = f.update("/start " + ticket);
  assert.equal((await f.inbound(update, "")).status, 404);
  assert.equal((await f.inbound(update, "wrong")).status, 404);
  for (const change of [{ chat: { id: target, type: "group" } }, { from: { id: 15, is_bot: false } },
    { from: { id: target, is_bot: true } }, { forward_origin: {} }, { date: now / 1000 - 301 },
    { via_bot: {} }, { text: "/start " + ticket + " extra" }]) {
    assert.equal((await f.inbound({ ...update, message: { ...update.message, ...change } })).status, 204);
  }
  assert.equal((await f.inbound(update)).status, 200);
  assert.equal((await f.inbound(update)).status, 204);
  assert.equal((await f.inbound(f.update(update.message.text))).status, 204);
});

test("codes are attempt limited, session bound, expiring and single-use", async t => {
  const f = await setup(t);
  const { data: { ticket } } = await f.start();
  assert.equal((await f.start()).status, 429);
  const otp = await f.code(ticket);
  for (const auth of [f.again, f.other]) assert.equal((await f.verify(ticket, otp, auth)).status, 409);
  for (let i = 0; i < 4; i++) assert.equal((await f.verify(ticket, "00000000")).status, 400);
  assert.equal((await f.verify(ticket, "00000000")).status, 409);
  assert.equal((await f.verify(ticket, otp)).status, 409);
  const next = await f.verified();
  assert.equal((await f.verify(next, "00000000")).status, 409);
  assert.equal((await f.confirm(next, {}, f.again)).status, 409);
  f.advance(300_001);
  assert.equal((await f.confirm(next)).status, 409);
  assert.equal((await f.status()).data.linked, false);
});

test("cancelling invalidates pending evidence and membership is rechecked on confirmation", async t => {
  const f = await setup(t);
  const ticket = await f.verified();
  assert.equal((await f.call("DELETE", path + "/link", { ticket, multisig })).status, 204);
  assert.equal((await f.confirm(ticket)).status, 409);
  const next = await f.verified();
  f.loseMembership();
  assert.equal((await f.confirm(next)).status, 403);
  assert.equal((await f.start()).status, 403);
  assert.equal((await f.status()).data.linked, false);
});

test("another wallet cannot inspect, replace or remove a linked chat", async t => {
  const f = await setup(t);
  assert.equal((await f.confirm(await f.verified())).status, 201);
  assert.equal((await f.status(f.other)).data.registered, false);
  assert.equal((await f.confirm(await f.verified(f.other), {}, f.other)).status, 409);
  assert.equal((await f.call("DELETE", path, { multisig }, f.other)).status, 204);
  assert.equal((await f.status()).data.linked, true);
  f.loseMembership();
  assert.equal((await f.call("DELETE", path, { multisig })).status, 204);
  assert.equal((await f.status()).data.registered, false);
});

test("chat /stop cancels future notifications, queued deliveries and unfinished proofs", async t => {
  const f = await setup(t);
  assert.equal((await f.confirm(await f.verified())).status, 201);
  const event = notificationMessage({ multisig, type: "proposal.new", index: "42", eventId: "paired", webOrigin });
  f.store.enqueue(event.notification, event.payload, f.time());
  assert.equal(f.store.pending(f.time(), 10).length, 1);
  const unfinished = await f.verified();
  assert.equal((await f.inbound(f.update("/stop"))).status, 200);
  assert.equal((await f.status()).data.registered, false);
  assert.equal((await f.confirm(unfinished)).status, 409);
  assert.equal(f.store.pending(f.time(), 10).length, 0);
});

test("disabled management still allows an authenticated owner to remove a legacy destination", async t => {
  const f = await setup(t, true);
  f.store.register(owner, { multisig, channel: "telegram", target: String(target), events: ["proposal.new"] });
  assert.deepEqual((await f.call("GET", path + "/availability")).data, { available: false });
  assert.equal((await f.status()).data.registered, true);
  assert.equal((await f.status()).data.linked, false);
  assert.equal((await f.start()).status, 404);
  assert.equal((await f.call("DELETE", path, { multisig })).status, 204);
  assert.equal((await f.status()).data.registered, false);
});
