import { strict as assert } from "node:assert";
import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { decodeBase58 } from "../../app/address.ts";
import { GENESIS_HASH, SigningNetworkError } from "../../app/cluster.ts";
import { defaultSettings } from "../../app/settings.ts";
import { encodeBase58 } from "../sign/intent.ts";
import { memberDestination, MemberSessionError, memberLifetime, prepareMemberReview } from "./memberSession.ts";

const app = "https://treasury.example";
const server = "https://api.example";
const userInfo = new URL(server);
userInfo.username = "example";
const settings = defaultSettings({ serverUrl: server });
const failure = (code: MemberSessionError["reason"]) => (error: unknown) =>
  error instanceof MemberSessionError && error.reason === code;

function fixture(t: TestContext) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const wallet = encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  const token = randomBytes(32).toString("base64url");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const review = prepareMemberReview(settings, wallet, app, server);
  const counters = { signed: 0, proofs: 0, rpc: 0, requests: 0, ended: 0 };
  const data = { token, address: wallet, expiresAt: review.expiresAt };
  const callbacks = {
    current: true,
    genesis: GENESIS_HASH["mainnet-beta"],
    authenticate: async (): Promise<Response> => Response.json(data),
    authorized: async (_url: string, _init: RequestInit): Promise<Response> => Response.json({ ok: true }),
  };
  const request: typeof fetch = async (input, init = {}) => {
    const url = String(input), headers = new Headers(init.headers);
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.ok(!headers.has("cookie"));
    if (url === server + "/v1/session") {
      assert.equal(headers.has("authorization"), false);
      assert.equal(init.method, "POST");
      const proof = JSON.parse(String(init.body));
      assert.deepEqual(Object.keys(proof).sort(), ["address", "message", "signature"]);
      assert.equal(proof.address, wallet);
      assert.equal(proof.message, review.message);
      assert.ok(verify(null, Buffer.from(proof.message), publicKey, decodeBase58(proof.signature)!));
      counters.proofs++;
      return callbacks.authenticate();
    }
    if (headers.has("authorization")) {
      assert.ok(headers.get("authorization") === "Bearer " + token);
      assert.ok(url.startsWith(server + "/v1/"));
      counters.requests++;
      return callbacks.authorized(url, init);
    }
    const { id, method } = JSON.parse(String(init.body));
    assert.equal(method, "getGenesisHash");
    counters.rpc++;
    return Response.json({ jsonrpc: "2.0", id, result: callbacks.genesis });
  };
  const options = {
    signal: controller.signal, request, current: () => callbacks.current, onEnd: () => { counters.ended++; },
    signMessage: async (bytes: Uint8Array) => {
      counters.signed++;
      return new Uint8Array(sign(null, bytes, privateKey));
    },
  };
  return { wallet, counters, review, data, callbacks, options, controller };
}

test("only the app or build-time server can receive a proof, with loopback reserved for local development", () => {
  assert.deepEqual(memberDestination(app, "", server), { ok: false, reason: "unset" });
  assert.deepEqual(memberDestination(app, app, ""), { ok: true, origin: { app, server: app } });
  assert.deepEqual(memberDestination(app, server, server + "/"), { ok: true, origin: { app, server } });
  assert.deepEqual(memberDestination(app, "https://custom.example", server), { ok: false, reason: "custom" });
  assert.deepEqual(memberDestination("http://localhost:5383", "https://custom.example", ""), { ok: false, reason: "custom" });
  assert.deepEqual(memberDestination(app, "http://localhost:5383", "http://localhost:5383"), { ok: false, reason: "insecure" });
  for (const untrusted of ["http://server.example", "http://127.0.0.1", server + "/path", server + "?key=example",
    userInfo.href, server + "#x", "https://api.example/../", "javascript:void(0)", "null"]) {
    assert.equal(memberDestination(app, untrusted, untrusted).ok, false);
  }
  assert.equal(memberDestination("http://localhost:8401", "http://localhost:8401", "").ok, true);
  assert.equal(memberDestination("file://", server, server).ok, false);
  assert.throws(() => prepareMemberReview(settings, "bad", app, server), failure("endpoint"));
});

test("the review pins wallet, app, deployment, network and expiration and uses a fresh nonce each time", t => {
  const { wallet, review, counters } = fixture(t);
  const devnet = prepareMemberReview({ ...settings, network: "devnet" }, wallet, app, server);
  assert.ok(review.message.startsWith("treasury.example wants you to sign in with your Solana account:\n" + wallet + "\n\n"));
  assert.ok(review.message.includes(server));
  assert.match(review.message, /URI: https:\/\/treasury\.example\/\nVersion: 1\nChain ID: mainnet\nNonce: [0-9a-f]{32}\n/);
  assert.match(devnet.message, /\nChain ID: devnet\n/);
  assert.notEqual(review.message.match(/Nonce: (.+)/)?.[1], devnet.message.match(/Nonce: (.+)/)?.[1]);
  assert.ok(review.message.endsWith("Expiration Time: " + new Date(review.expiresAt).toISOString()));
  assert.equal(Date.parse(review.message.match(/Issued At: (.+)/)![1]!) + memberLifetime, review.expiresAt);
  assert.equal(counters.rpc + counters.proofs + counters.signed, 0);
  assert.ok(Object.isFrozen(review) && Object.isFrozen(review.origin));
});

test("one real offline Ed25519 signature covers the exact displayed bytes, and feature clients receive no token", async t => {
  const { counters, review, options, callbacks, data } = fixture(t);
  const grant = await review.exchange(options);
  assert.equal(grant.expiresAt, review.expiresAt);
  assert.deepEqual(Object.keys(grant).sort(), ["close", "expiresAt", "fetcher"]);
  assert.ok(!JSON.stringify(grant).includes(data.token));
  await assert.rejects(review.exchange(options), failure("expired"));
  callbacks.authorized = async (_, init) => {
    assert.equal(init.keepalive, false);
    assert.equal(init.method, "POST");
    assert.equal(init.body, "{}");
    assert.equal(new Headers(init.headers).get("content-type"), "application/json");
    return Response.json({ ok: true });
  };
  for (const path of ["mcp/codes", "devices", "squadrons/member/policy", "notify/telegram/link"]) {
    const result = await grant.fetcher(server + "/v1/" + path, {
      method: "POST", body: "{}", credentials: "include", redirect: "follow", keepalive: true,
      headers: { authorization: "ignored", cookie: "ignored", "content-type": "application/json" },
    });
    assert.equal(result.status, 200);
  }
  assert.deepEqual(counters, { rpc: 2, signed: 1, proofs: 1, requests: 4, ended: 0 });
  grant.close();
  grant.close();
  await assert.rejects(grant.fetcher(server + "/v1/devices"), failure("expired"));
  assert.equal(counters.ended, 1);
});

test("cross-origin, credential-bearing, relay, redirect and traversal targets cannot receive a grant", async t => {
  const { counters, review, options, callbacks } = fixture(t);
  const grant = await review.exchange(options);
  for (const url of ["/v1/devices", app + "/v1/mcp/codes", server + ".other/v1/devices", userInfo.href + "v1/devices",
    server + "/v1/mcp/../session", server + "/v1/notify/telegram/webhook", server + "/v1/rpc", server + "/v1/session",
    server + "/v1/mcp%2fclients", server + "/v1/mcp/clients#leak", server + "/v1/mcp/%2e%2e/devices"]) {
    await assert.rejects(grant.fetcher(url), failure("endpoint"));
  }
  assert.equal(counters.requests, 0);
  callbacks.authorized = async () => Object.defineProperty(Response.json({}), "redirected", { value: true });
  await assert.rejects(grant.fetcher(server + "/v1/devices"), failure("endpoint"));
  callbacks.authorized = async () => Object.defineProperty(Response.json({}), "url", { value: app + "/v1/devices" });
  await assert.rejects(grant.fetcher(server + "/v1/devices"), failure("endpoint"));
});

test("a denied proof, a changed wallet, a mutated message or the wrong cluster cannot reach sign-in", async t => {
  for (const scenario of ["denied", "changed", "tampered", "wrong-cluster", "cancelled"] as const) {
    const { review, counters, callbacks, options, controller } = fixture(t);
    const signMessage = options.signMessage;
    options.signMessage = async bytes => {
      if (scenario === "denied") throw new Error("untrusted wallet text");
      if (scenario === "changed") callbacks.current = false;
      if (scenario === "tampered") bytes.fill(0);
      if (scenario === "cancelled") controller.abort();
      return signMessage(bytes);
    };
    if (scenario === "wrong-cluster") callbacks.genesis = GENESIS_HASH.devnet;
    await assert.rejects(review.exchange(options), scenario === "wrong-cluster" ?
      (error: unknown) => error instanceof SigningNetworkError && error.reason === "wrongCluster" :
      failure(scenario === "denied" ? "wallet" : scenario === "tampered" ? "signature" : "changed"));
    if (scenario === "wrong-cluster") assert.equal(counters.signed, 0);
    assert.equal(counters.proofs, 0);
  }
});

test("malformed or redirected sessions, overlong grants and stale responses cannot open a session", async t => {
  for (const scenario of ["token", "wallet", "expired", "late", "oversized", "redirect", "denied", "limit", "busy", "changed"] as const) {
    const { review, callbacks, options, data } = fixture(t);
    callbacks.authenticate = async () => {
      if (scenario === "token") return Response.json({ ...data, token: "invalid" });
      if (scenario === "wallet") return Response.json({ ...data, address: "1".repeat(32) });
      if (scenario === "expired") return Response.json({ ...data, expiresAt: Date.now() - 1 });
      if (scenario === "late") return Response.json({ ...data, expiresAt: review.expiresAt + 1 });
      if (scenario === "oversized") return new Response("x".repeat(4000));
      if (scenario === "redirect") return Object.defineProperty(Response.json(data), "redirected", { value: true });
      if (scenario === "denied") return new Response(null, { status: 401 });
      if (scenario === "limit") return new Response(null, { status: 429 });
      if (scenario === "busy") return new Response(null, { status: 503 });
      callbacks.current = false;
      return Response.json(data);
    };
    const errors = { redirect: "endpoint", denied: "refused", limit: "busy", busy: "unavailable", changed: "changed" } as const;
    await assert.rejects(review.exchange(options), failure(errors[scenario as keyof typeof errors] ?? "invalid"));
  }
});

test("switching accounts, signing out or expiring closes retained callbacks and in-flight requests", async t => {
  for (const scenario of ["changed", "abort", "close", "unauthorized"] as const) {
    const { review, counters, callbacks, options, controller } = fixture(t);
    const grant = await review.exchange(options);
    let captured: AbortSignal | null | undefined;
    callbacks.authorized = async (_, init) => {
      captured = init.signal;
      if (scenario === "changed") callbacks.current = false;
      if (scenario === "abort") controller.abort();
      if (scenario === "close") grant.close();
      return new Response(null, { status: 401 });
    };
    const result = grant.fetcher(server + "/v1/devices");
    if (scenario === "unauthorized") assert.equal((await result).status, 401);
    else await assert.rejects(result, failure("expired"));
    assert.equal(captured?.aborted, true);
    await assert.rejects(grant.fetcher(server + "/v1/devices"), failure("expired"));
    assert.equal(counters.requests, 1);
    assert.equal(counters.ended, 1);
  }
});

test("the server can shorten a grant, and the local timeout also expires a retained fetcher", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { review, counters, callbacks, options, data } = fixture(t);
  callbacks.authenticate = async () => Response.json({ ...data, expiresAt: Date.now() + 1500 });
  const grant = await review.exchange(options);
  t.mock.timers.tick(1500);
  assert.equal(counters.ended, 1);
  await assert.rejects(grant.fetcher(server + "/v1/devices"), failure("expired"));
  assert.equal(counters.requests, 0);
});

test("a proof expires before wallet launch if review was left open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { review, counters, options } = fixture(t);
  t.mock.timers.tick(4 * 60_000);
  await assert.rejects(review.exchange(options), failure("expired"));
  assert.equal(counters.signed, 0);
});
