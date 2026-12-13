import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { AlertError, availability, serverClient } from "./serverClient.ts";
import type { Availability, EventType } from "./serverClient.ts";
import type { MemberFetch } from "../connect/memberSession.ts";

const server = "https://treasury.example";
const base = server + "/v1/notify/telegram";
const multisig = "11111111111111111111111111111111";
const wallet = "So11111111111111111111111111111111111111112";
const channel = { available: true, username: "OfflineFixtureBot" } as const;
const events: EventType[] = ["proposal.new", "proposal.executed"];
const refusal = (reason: AlertError["reason"]) => (error: unknown) => error instanceof AlertError && error.reason === reason;
function fixture() {
  const controller = new AbortController();
  const ticket = randomBytes(24).toString("base64url");
  const code = "14285701";
  const expiresAt = Date.now() + 120_000;
  const pending = { wallet, multisig, ticket, events, expiresAt, botUrl: "https://t.me/" + channel.username + "?start=" + ticket };
  const verified = { wallet, multisig, events, expiresAt, verified: true };
  const status = { ...channel, wallet, multisig, events, linked: true, registered: true };
  const calls: { path: string; method: string; body: unknown }[] = [];
  const steps: Response[] = [];
  const request: MemberFetch = async (url, init) => {
    assert.ok(url.startsWith(base));
    assert.ok(!url.includes(code) && !url.includes(ticket));
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("cookie"), false);
    calls.push({ path: url.slice(base.length), method: init!.method!, body: init?.body && JSON.parse(String(init.body)) });
    return steps.shift()!;
  };
  const client = serverClient(server, request, { multisig, wallet, expiresAt: Date.now() + 360_000, signal: controller.signal });
  return { request, client, ticket, code, pending, verified, status, calls, steps, controller };
}

test("public availability carries no wallet or ambient credentials, distinguishing disabled capability from failure", async () => {
  const f = fixture();
  f.steps.push(Response.json(channel), Response.json({ available: false }), new Response("", { status: 404 }),
    new Response("", { status: 503 }), Response.json({ available: true, username: "https://t.me/notabot" }));
  const load = () => availability(server, f.controller.signal, f.request);
  assert.deepEqual(await load(), channel);
  assert.deepEqual(await load(), { available: false, management: true });
  assert.deepEqual(await load(), { available: false, management: false });
  await assert.rejects(load(), refusal("offline"));
  await assert.rejects(load(), refusal("invalid"));
  assert.ok(f.calls.every(item => item.path === "/availability" && item.body === undefined));
});

test("an owner can verify and consent exactly once, then revoke with a separate signed-session request", async () => {
  const { client, ticket, code, calls, steps, pending, status, verified } = fixture();
  steps.push(Response.json(status), Response.json(pending, { status: 201 }), Response.json(verified),
    Response.json(status, { status: 201 }), new Response(null, { status: 204 }));
  const current = await client.status();
  assert.deepEqual(current, { capability: channel, linked: true, registered: true, events });
  const challenge = await client.begin(current.capability, events);
  assert.ok(Object.isFrozen(challenge.events));
  await assert.rejects(client.confirm(challenge, true), refusal("invalid"));
  await client.verify(challenge, code);
  await assert.rejects(client.confirm(challenge, false), refusal("invalid"));
  assert.deepEqual(await client.confirm(challenge, true), current);
  await assert.rejects(client.confirm(challenge, true), refusal("expired"));
  await client.revoke();
  assert.deepEqual(calls, [
    { method: "GET", path: "?multisig=" + multisig, body: undefined },
    { method: "POST", path: "/link", body: { multisig, events } },
    { method: "POST", path: "/verify", body: { multisig, ticket, code } },
    { method: "POST", path: "/confirm", body: { multisig, ticket, events, consent: true } },
    { method: "DELETE", path: "", body: { multisig } },
  ]);
});

test("cancellation invalidates the pending link, keeps secrets out of URLs and never confirms", async () => {
  const { client, ticket, code, calls, steps, pending } = fixture();
  steps.push(Response.json(pending, { status: 201 }), new Response(null, { status: 204 }));
  const challenge = await client.begin(channel, events);
  await client.cancel(challenge);
  await assert.rejects(client.verify(challenge, code), refusal("expired"));
  assert.deepEqual(calls[1], { path: "/link", method: "DELETE", body: { multisig, ticket } });
  assert.equal(calls.length, 2);
});

test("invalid origins, bot names, swapped tickets, and altered event scopes fail before a link is shown", async () => {
  const { client, steps, pending } = fixture();
  for (const bad of [
    { wallet: multisig }, { multisig: wallet }, { botUrl: pending.botUrl.replace("https", "http") },
    { botUrl: pending.botUrl.replace("t.me/", "t.me.example/") }, { botUrl: pending.botUrl + "#other" },
    { botUrl: pending.botUrl.replace("OfflineFixtureBot", "AnotherBot") }, { botUrl: pending.botUrl + "&other=true" },
    { ticket: randomBytes(24).toString("base64url") }, { ticket: undefined }, { events: events.slice(1) },
    { events: ["proposal.new", "proposal.new"] }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 900_000 },
  ]) {
    steps.push(Response.json({ ...pending, ...bad }, { status: 201 }));
    await assert.rejects(client.begin(channel, events), refusal("invalid"));
  }
  await assert.rejects(client.begin(channel, []), refusal("invalid"));
  await assert.rejects(client.begin(channel, ["position.health"] as unknown as EventType[]), refusal("invalid"));
  await assert.rejects(client.begin({ available: false, management: true } as Availability, events), refusal("unavailable"));
});

test("a wallet switch or a server response for a different squadron cannot carry consent across accounts", async () => {
  const { client, steps, status, controller, calls } = fixture();
  for (const bad of [
    { wallet: undefined }, { wallet: multisig }, { multisig: wallet }, { registered: false },
    { linked: false }, { events: ["unsupported"] }, { available: false }, { username: "@bad" },
  ]) {
    steps.push(Response.json({ ...status, ...bad }));
    await assert.rejects(client.status(), refusal("invalid"));
  }
  const count = calls.length;
  controller.abort();
  await assert.rejects(client.revoke());
  assert.equal(calls.length, count);
});

test("a wrong code can be corrected, but a swapped verification or consent response is refused", async () => {
  const { client, steps, pending, code, verified, status } = fixture();
  steps.push(Response.json(pending, { status: 201 }), Response.json({ error: { code: "PAIRING_CODE" } }, { status: 400 }),
    Response.json({ ...verified, events: events.slice(1) }), Response.json(verified),
    Response.json({ ...status, events: events.slice(1) }, { status: 201 }));
  const challenge = await client.begin(channel, events);
  await assert.rejects(client.verify(challenge, "not valid"), refusal("code"));
  await assert.rejects(client.verify(challenge, code), refusal("code"));
  await assert.rejects(client.verify(challenge, code), refusal("invalid"));
  await assert.rejects(client.confirm(challenge, true), refusal("invalid"));
  await client.verify(challenge, code);
  await assert.rejects(client.confirm(challenge, true), refusal("invalid"));
});

test("ownership and rate-limit errors are actionable without disclosing provider text", async () => {
  const { client, steps } = fixture();
  const cases = [
    [401, "INVALID_SESSION", "session"], [403, "MEMBERSHIP", "member"], [409, "TARGET_OWNED", "taken"],
    [429, "DEVICE_LIMIT", "limit"], [429, "PAIRING_LIMIT", "busy"], [409, "PAIRING_EXPIRED", "expired"],
  ] as const;
  for (const [status, code, reason] of cases) {
    steps.push(Response.json({ error: { code, message: "untrusted provider text" } }, { status }));
    await assert.rejects(client.status(), error => refusal(reason)(error) && !String(error).includes("untrusted"));
  }
});

test("inactive saved connections can be removed without any active sender or membership check", async () => {
  const { client, steps, calls } = fixture();
  steps.push(Response.json({ wallet, multisig, registered: true, linked: false, available: false, events: [] }),
    new Response(null, { status: 204 }));
  const result = await client.status();
  assert.deepEqual(result, { capability: { available: false, management: true }, registered: true, linked: false, events: [] });
  await client.revoke();
  assert.equal(calls[1]?.method, "DELETE");
});
