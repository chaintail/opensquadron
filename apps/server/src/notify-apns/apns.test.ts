import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { sensitiveHeaders, type ClientHttp2Session } from "node:http2";
import { alertBody, apnsConfig, createApnsProvider, lifetimeMs, validDeviceToken,
  type ApnsConfig, type ApnsDelivery } from "./index.ts";
import { transport, type Dial, type Post, type Response } from "./transport.ts";

const instant = 1_800_000_000_000;
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const settings: ApnsConfig = { environment: "sandbox", topic: "invalid.example.app", signingKey: key,
  keyId: "EXAMPLE001", teamId: "EXAMPLE002" };
const payload = { type: "proposal.new" as const, multisig: "11111111111111111111111111111111",
  index: "18446744073709551615", title: "personal metadata", body: "private financial detail" };
function fixture(response: Response = { status: 200 }) {
  let now = instant;
  const requests: Post[] = [];
  let closed = false;
  const provider = createApnsProvider(settings, { now: () => now, driver: {
    async send(request) { requests.push(request); return response; },
    close() { closed = true; },
  } });
  const message: ApnsDelivery = { target: randomBytes(32).toString("hex"), payload,
    queuedAt: now, registeredAt: now - 1000, scope: provider.scope,
    dedupeKey: createHash("sha256").update("fixture-event").digest("hex") };
  return { provider, requests, message, move(ms: number) { now += ms; }, closed: () => closed };
}

test("credentials are optional as a set and only accept ES256 with explicit routing", () => {
  assert.equal(apnsConfig({}), undefined);
  const env = { APNS_ENVIRONMENT: settings.environment, APNS_TOPIC: settings.topic, APNS_TEAM_ID: settings.teamId,
    APNS_KEY_ID: settings.keyId, APNS_PRIVATE_KEY_BASE64: Buffer.from(key.export({ type: "pkcs8", format: "pem" })).toString("base64") };
  const config = apnsConfig(env)!;
  assert.equal(config.signingKey.asymmetricKeyType, "ec");
  assert.ok(!JSON.stringify(config).includes(env.APNS_PRIVATE_KEY_BASE64));
  for (const field of Object.keys(env)) assert.throws(() => apnsConfig({ ...env, [field]: undefined }), /Invalid server configuration/);
  const other = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey;
  for (const changes of [{ APNS_TOPIC: "malformed\nbundle" }, { APNS_ENVIRONMENT: "prod" },
    { APNS_TEAM_ID: "INVALID" }, { APNS_PRIVATE_KEY_BASE64: "unknown" },
    { APNS_PRIVATE_KEY_BASE64: Buffer.from(other.export({ format: "pem", type: "pkcs8" })).toString("base64") }]) {
    assert.throws(() => apnsConfig({ ...env, ...changes }), { message: "Invalid server configuration for Apple notifications" });
  }
});

test("generic alert carries validated routing fields only, preserving a full u64 index", () => {
  const data = JSON.parse(alertBody({ ...payload, link: "https://example.invalid/path" } as typeof payload)!);
  assert.deepEqual(data, {
    aps: { alert: { title: "OpenSquadron", body: "Open the app to review an update." } },
    osq: { type: payload.type, multisig: payload.multisig, index: payload.index },
  });
  assert.ok(!("index" in JSON.parse(alertBody({ ...payload, index: undefined })!).osq));
  for (const index of ["-1", "01", "18446744073709551616", "../../", "1.5"]) assert.equal(alertBody({ ...payload, index }), undefined);
  assert.equal(alertBody({ ...payload, multisig: "1".repeat(33) }), undefined);
});

test("a verified P1363 ES256 JWT is reused, rotates at 45 minutes and never reaches a log", async () => {
  const f = fixture();
  assert.deepEqual(await f.provider.send(f.message), { delivered: true });
  const first = f.requests[0]!;
  const [header, claims, signature] = first.bearer.split(".");
  const parse = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  assert.deepEqual(parse(header!), { alg: "ES256", kid: settings.keyId });
  assert.deepEqual(parse(claims!), { iss: settings.teamId, iat: instant / 1000 });
  const bytes = Buffer.from(signature!, "base64url");
  assert.equal(bytes.length, 64);
  assert.ok(verify("sha256", Buffer.from(header + "." + claims),
    { key: createPublicKey(key), dsaEncoding: "ieee-p1363" }, bytes));
  assert.equal(first.expiration, (instant + lifetimeMs) / 1000);
  f.move(44 * 60_000);
  await f.provider.send(f.message);
  assert.ok(f.requests[1]!.bearer === first.bearer);
  f.move(60_000);
  await f.provider.send(f.message);
  assert.ok(f.requests[2]!.bearer !== first.bearer);
  assert.equal(f.requests[2]!.collapse, first.collapse);
  assert.equal(f.requests[2]!.expiration, first.expiration);
  f.provider.close();
  await f.provider.send(f.message);
  assert.equal(f.closed(), true);
  assert.equal(f.requests.length, 3);
});

test("variable-length opaque token bytes are accepted only as bounded lowercase hex", () => {
  for (const length of [24, 32, 64, 96]) assert.ok(validDeviceToken(randomBytes(length).toString("hex")));
  for (const token of ["", "abc", "AB", "aa\n", "x2", "aa/cc", "f".repeat(1026)]) assert.equal(validDeviceToken(token), false);
});

test("expired, future, invalid and mismatched-scope records never reach the driver", async () => {
  const f = fixture();
  const prod = createApnsProvider({ ...settings, environment: "production" });
  const alternate = createApnsProvider({ ...settings, topic: "invalid.example.other" });
  assert.notEqual(prod.scope, f.provider.scope);
  assert.notEqual(alternate.scope, f.provider.scope);
  for (const change of [{ scope: prod.scope }, { scope: "" }, { target: "invalid" }, { dedupeKey: "x" },
    { queuedAt: instant - lifetimeMs }, { queuedAt: instant + 1 }, { registeredAt: instant + 1 },
    { payload: { ...payload, index: "01" } }]) {
    assert.deepEqual(await f.provider.send({ ...f.message, ...change }), { delivered: false, action: "drop" });
  }
  assert.equal(f.requests.length, 0);
  prod.close(); alternate.close();
});

test("retirement requires a token error for the current registration", async () => {
  for (const [status, reason, timestamp] of [[410, "Unregistered", instant], [400, "BadDeviceToken", undefined],
    [400, "DeviceTokenNotForTopic", undefined]] as const) {
    const f = fixture({ status, reason, timestamp });
    assert.deepEqual(await f.provider.send(f.message), { delivered: false, action: "retire", invalidatedAt: instant });
  }
  for (const response of [{ status: 410, timestamp: instant - 5000 }, { status: 410 }, { status: 410, timestamp: instant + 1 },
    { status: 403, reason: "InvalidProviderToken" }, { status: 413 }, { status: 400, reason: "BadTopic" }]) {
    const f = fixture(response);
    assert.deepEqual(await f.provider.send(f.message), { delivered: false, action: "drop" });
  }
});

test("rate limits and 5xx use bounded retries within the original expiration window", async () => {
  for (const [response, retryAfterMs] of [[{ status: 500 }, 900_000], [{ status: 503 }, 900_000],
    [{ status: 429 }, 60_000], [{ status: 429, retryAfterMs: 700_000 }, 700_000],
    [{ status: 429, reason: "TooManyProviderTokenUpdates" }, 1_200_000]] as const) {
    const f = fixture(response);
    assert.deepEqual(await f.provider.send(f.message), { delivered: false, action: "retry", retryAfterMs });
    f.move(lifetimeMs - 1);
    assert.deepEqual(await f.provider.send(f.message), { delivered: false, action: "drop" });
  }
});

test("an early token expiry cannot force rotations more often than 20 minutes", async () => {
  const f = fixture({ status: 403, reason: "ExpiredProviderToken" });
  await f.provider.send(f.message);
  f.move(19 * 60_000);
  await f.provider.send(f.message);
  assert.equal(f.requests.length, 1);
  f.move(60_000);
  await f.provider.send(f.message);
  assert.ok(f.requests[0]!.bearer !== f.requests[1]!.bearer);
});

class Session extends EventEmitter {
  closed = false;
  destroyed = false;
  stream = new EventEmitter();
  headers: Record<string | symbol, unknown> = {};
  body = "";
  unref() { return this; }
  close() { this.closed = true; }
  destroy() { this.destroyed = true; this.stream.emit("close"); }
  request(headers: Record<string | symbol, unknown>) {
    this.headers = headers;
    this.stream = new EventEmitter();
    return Object.assign(this.stream, {
      end: (body: string) => { this.body = body; },
      destroy: () => this.stream.emit("close"),
    });
  }
  respond(status: number, text = "") {
    this.stream.emit("response", { ":status": status, "retry-after": "120" });
    if (text) this.stream.emit("data", Buffer.from(text));
    this.stream.emit("end");
    this.stream.emit("close");
  }
}
function mock() {
  const sessions: Session[] = [];
  const origins: string[] = [];
  const dial: Dial = (origin, options) => {
    assert.equal(options.minVersion, "TLSv1.2");
    assert.equal(options.rejectUnauthorized, true);
    const session = new Session();
    sessions.push(session); origins.push(origin);
    return session as unknown as ClientHttp2Session;
  };
  return { sessions, origins, dial };
}

test("mock HTTP/2 verifies isolated gateways, sensitive headers, reuse, GOAWAY and bounded response handling", async () => {
  const f = fixture();
  await f.provider.send(f.message);
  const post = f.requests[0]!;
  for (const environment of ["sandbox", "production"] as const) {
    const test = mock();
    const driver = transport(environment, test.dial);
    const sent = driver.send(post);
    const client = test.sessions[0]!;
    assert.equal(test.origins[0], environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
    const h = client.headers;
    assert.equal(h[":method"], "POST");
    assert.ok(h[":path"] === "/3/device/" + post.target && h.authorization === "bearer " + post.bearer);
    assert.ok((h[sensitiveHeaders] as string[]).includes(":path"));
    assert.ok((h[sensitiveHeaders] as string[]).includes("authorization"));
    assert.equal(h["apns-push-type"], "alert");
    assert.equal(h["apns-priority"], "5");
    assert.equal(h["apns-topic"], settings.topic);
    assert.equal(h["apns-collapse-id"], f.message.dedupeKey);
    assert.equal(client.body, post.body);
    client.respond(200);
    assert.equal((await sent).status, 200);
    const retired = driver.send(post);
    client.respond(410, JSON.stringify({ reason: "Unregistered", timestamp: instant }));
    assert.equal((await retired).timestamp, instant);
    assert.equal(test.sessions.length, 1);
    client.emit("goaway");
    const retry = driver.send(post);
    assert.equal(test.sessions.length, 2);
    test.sessions[1]!.respond(429);
    assert.equal((await retry).retryAfterMs, 120_000);
    const large = driver.send(post);
    test.sessions[1]!.respond(503, "0".repeat(4097));
    await assert.rejects(large, /transport unavailable/);
    driver.close();
    assert.equal(test.sessions[1]!.destroyed, true);
  }
});

test("stream error and oversized payload are sanitized before leaving the driver", async () => {
  const f = fixture();
  await f.provider.send(f.message);
  const test = mock(), driver = transport("sandbox", test.dial);
  await assert.rejects(driver.send({ ...f.requests[0]!, body: "x".repeat(4097) }), /transport unavailable/);
  assert.equal(test.sessions.length, 0);
  const failure = driver.send(f.requests[0]!);
  test.sessions[0]!.stream.emit("error", new Error("private detail"));
  await assert.rejects(failure, { message: "APNs transport unavailable" });
  driver.close();
});

test("a stalled stream times out and cannot leave a pending delivery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  await f.provider.send(f.message);
  const test = mock(), driver = transport("sandbox", test.dial);
  const pending = driver.send(f.requests[0]!);
  t.mock.timers.tick(10_001);
  await assert.rejects(pending, /transport unavailable/);
  driver.close();
});
