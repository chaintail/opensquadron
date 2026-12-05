/**
 * QA-03c second pass, AG-12 regression tests:
 *
 * - An unauthenticated flood from a shared proxy/tunnel peer cannot block `POST /v1/session`
 *   (member sign-in) or `PATCH /v1/squadrons/:multisig/agent {"paused":true}` (pure pause).
 * - Signed-in sessions use their own per-session bucket on the global limiter.
 * - `CF-Connecting-IP` is honored ONLY when the socket peer matches `TRUSTED_PROXY_PEER`;
 *   `X-Forwarded-For` is never honored and `trust proxy` remains false.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { ApiErrorSchema, SessionResponseSchema } from "@opensquadron/contracts";
import { AgentKeyService } from "../agent-host/keys/index.ts";
import { encodeBase58 } from "./base58.ts";
import { createApp, loadConfig } from "./index.ts";

const INSTANT = Date.parse("2026-12-04T12:00:00.000Z");

function makeWallet() {
  const pair = generateKeyPairSync("ed25519");
  const address = new PublicKey(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toBase58();
  return {
    address,
    proof(nowMs = INSTANT) {
      const nonce = randomBytes(16).toString("hex");
      const message = `treasury.example wants you to sign in with your Solana account:\n${address}\n\nSign in to OpenSquadron.\n\nURI: https://treasury.example/\nVersion: 1\nChain ID: mainnet\nNonce: ${nonce}\nIssued At: ${new Date(nowMs).toISOString()}`;
      return { address, message, signature: encodeBase58(sign(null, Buffer.from(message), pair.privateKey)) };
    },
  };
}

test("AG-12: an unauthenticated flood from the shared tunnel peer cannot block sign-in or pausing the agent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-ag12-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const multisig = "11111111111111111111111111111112";
  const victim2 = "SysvarC1ock11111111111111111111111111111111";
  const member = makeWallet();
  const attacker = makeWallet();
  const agentEnv = {
    AGENT_KEY_SECRET: randomBytes(32).toString("hex"),
    AGENT_KEYS_DIR: join(dir, "keys"),
  };
  AgentKeyService.fromEnv(agentEnv).create(multisig);

  let readMemberCalls = 0;
  const runtime = await createApp(
    loadConfig({
      PORT: "38099",
      DATABASE_PATH: ":memory:",
      SIWS_ORIGIN: "https://treasury.example",
      RATE_LIMIT_MAX: "120",
      SESSION_RATE_LIMIT_MAX: "3",
    }),
    {
      now: () => INSTANT,
      readMember: async (ms, key) => {
        readMemberCalls++;
        return ms === multisig && key === member.address ? { key, initiate: true, vote: true, execute: true } : null;
      },
      agent: { env: agentEnv },
    },
  );
  t.after(() => runtime.close());
  const server = createServer(runtime.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const pauseWith = (bearer: string, targetMultisig = multisig) => fetch(`${base}/v1/squadrons/${targetMultisig}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: '{"paused":true}',
  });

  // Member signs in once before the flood to verify an existing session stays reachable AND to give
  // the attacker an already-used proof to replay during the flood.
  const preFloodProof = member.proof();
  const preFloodLogin = await fetch(`${base}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(preFloodProof),
  });
  assert.equal(preFloodLogin.status, 200);
  const existingMemberSession = SessionResponseSchema.parse(await preFloodLogin.json());

  // Attacker signs in with their own unrelated wallet before flooding.
  const attackerLogin = await fetch(`${base}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(attacker.proof()),
  });
  assert.equal(attackerLogin.status, 200);
  const attackerSession = SessionResponseSchema.parse(await attackerLogin.json());

  // Attacker: no session, any path, same peer as everyone behind cloudflared.
  for (let i = 0; i < 120; i++) {
    await (await fetch(`${base}/v1/no-such-route`)).arrayBuffer();
  }

  // Confirm the shared anonymous public bucket is indeed exhausted (429).
  const flooded = await fetch(`${base}/v1/no-such-route`);
  assert.equal(flooded.status, 429);
  assert.equal(ApiErrorSchema.parse(await flooded.json()).error.code, "RATE_LIMITED");

  // Unauthenticated / invalid-bearer requests (including fake-bearer pause) do NOT bypass the flooded public bucket.
  const unauthPause = await pauseWith("invalid-token");
  assert.equal(unauthPause.status, 429, "unauthenticated pause must not bypass public limiter (AG-12 pass 3)");
  const nonPause = await fetch(`${base}/v1/squadrons/${multisig}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer invalid-token" },
    body: '{"paused":false}',
  });
  assert.equal(nonPause.status, 429);

  // Pass 3 finding #1: Attacker floods POST /v1/session AND /v1/session/ with FORGED proofs naming
  // `member.address` (plus replays of `preFloodProof`) from the shared peer — must NOT lock out member!
  for (let i = 0; i < 6; i++) {
    const forged = { ...member.proof(), signature: encodeBase58(Buffer.alloc(64, i + 1)) };
    await (await fetch(`${base}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(forged),
    })).arrayBuffer();
    await (await fetch(`${base}/v1/session/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(preFloodProof),
    })).arrayBuffer();
    await (await fetch(`${base}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"bad":true}',
    })).arrayBuffer();
  }

  // Honest member can STILL sign in via POST /v1/session (and /v1/session/) with a valid fresh proof!
  const loginRes = await fetch(`${base}/v1/session/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(member.proof()),
  });
  assert.equal(loginRes.status, 200, "forged/replayed proofs naming member.address must never lock out member's valid SIWS proof");
  const session = SessionResponseSchema.parse(await loginRes.json());

  // Pass 3 finding #2: Unrelated valid session spamming pure pause against victim squadrons gets
  // rate-limited after SESSION_RATE_LIMIT_MAX (3) 403s and makes ZERO further outbound RPC calls!
  readMemberCalls = 0;
  assert.equal((await pauseWith(attackerSession.token, multisig)).status, 403);
  assert.equal((await pauseWith(attackerSession.token, victim2)).status, 403);
  assert.equal((await pauseWith(attackerSession.token, multisig)).status, 403);
  assert.equal(readMemberCalls, 3);

  const blockedSpam = await pauseWith(attackerSession.token, victim2);
  assert.equal(blockedSpam.status, 429, "unrelated session spamming pure pause 403s must be rate limited");
  assert.ok(Number(blockedSpam.headers.get("retry-after")) >= 1);
  assert.equal(readMemberCalls, 3, "rate-limited non-member pause spam must not trigger outbound readMember RPC calls");

  // Honest member pauses the agent (200) even under shared-peer flood AND even if their own public:session bucket is exhausted!
  for (let i = 0; i < 120; i++) {
    await (await fetch(`${base}/v1/health`, { headers: { authorization: `Bearer ${existingMemberSession.token}` } })).arrayBuffer();
  }
  assert.equal(
    (await fetch(`${base}/v1/health`, { headers: { authorization: `Bearer ${existingMemberSession.token}` } })).status,
    429,
  );
  const memberPause = await pauseWith(session.token);
  assert.equal(memberPause.status, 200, "signed-in member must always be able to pause the agent");
  const pausedBody = await memberPause.json() as { state: string };
  assert.equal(pausedBody.state, "paused");

  // Browser CORS preflight also remains reachable under flood.
  const preflight = await fetch(`${base}/v1/squadrons/${multisig}/agent`, {
    method: "OPTIONS",
    headers: { origin: "https://treasury.example" },
  });
  assert.equal(preflight.status, 204);
});

test("AG-12: CF-Connecting-IP is honored only when socket peer matches TRUSTED_PROXY_PEER and X-Forwarded-For is never honored", async (t) => {
  // Invalid TRUSTED_PROXY_PEER values (wildcards, CIDR, hostnames, lists) are refused by loadConfig.
  for (const bad of ["*", "127.0.0.0/8", "localhost", "127.0.0.1,10.0.0.1", "not-an-ip"]) {
    assert.throws(
      () => loadConfig({ PORT: "38100", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example", TRUSTED_PROXY_PEER: bad }),
      /TRUSTED_PROXY_PEER/,
      `expected TRUSTED_PROXY_PEER=${bad} to be rejected`,
    );
  }
  assert.equal(
    loadConfig({ PORT: "38100", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example", TRUSTED_PROXY_PEER: "" }).trustedProxyPeer,
    undefined,
  );

  async function startWithTrustedPeer(trustedProxyPeer: string | undefined) {
    const runtime = await createApp(
      loadConfig({
        PORT: "38100",
        DATABASE_PATH: ":memory:",
        SIWS_ORIGIN: "https://treasury.example",
        RATE_LIMIT_MAX: "2",
        ...(trustedProxyPeer !== undefined ? { TRUSTED_PROXY_PEER: trustedProxyPeer } : {}),
      }),
      { now: () => INSTANT, routesDirectory: join(tmpdir(), "os-ag12-empty-routes") },
    );
    t.after(() => runtime.close());
    assert.equal(runtime.app.get("trust proxy"), false);
    const server = createServer(runtime.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  // 1. Without TRUSTED_PROXY_PEER, CF-Connecting-IP is ignored (cannot spoof client identity).
  const untrustedBase = await startWithTrustedPeer(undefined);
  assert.equal((await fetch(`${untrustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 200);
  assert.equal((await fetch(`${untrustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.11" } })).status, 200);
  assert.equal((await fetch(`${untrustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.12" } })).status, 429);

  // 2. With a non-matching TRUSTED_PROXY_PEER, CF-Connecting-IP is still ignored.
  const wrongPeerBase = await startWithTrustedPeer("10.0.0.99");
  assert.equal((await fetch(`${wrongPeerBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 200);
  assert.equal((await fetch(`${wrongPeerBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.11" } })).status, 200);
  assert.equal((await fetch(`${wrongPeerBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.12" } })).status, 429);

  // 3. With matching TRUSTED_PROXY_PEER=127.0.0.1, valid CF-Connecting-IP isolates clients; X-Forwarded-For is ignored.
  const trustedBase = await startWithTrustedPeer("127.0.0.1");
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 200);
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 200);
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 429);
  // A different client behind the same tunnel peer still gets 200.
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "cf-connecting-ip": "203.0.113.11" } })).status, 200);
  // X-Forwarded-For alone never bypasses the peer bucket, and malformed CF-Connecting-IP falls back to peer.
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "x-forwarded-for": "198.51.100.1" } })).status, 200);
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "cf-connecting-ip": "198.51.100.2, 198.51.100.3" } })).status, 200);
  assert.equal((await fetch(`${trustedBase}/v1/health`, { headers: { "x-forwarded-for": "198.51.100.4" } })).status, 429);
});
