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
import { Keypair, PublicKey } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { makeSvm, setupMultisig } from "@opensquadron/testkit";
import { localRpc } from "../watcher/test-rpc.ts";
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
    AGENT_SQUADRONS: `${multisig},${victim2}`,
    READ_RPC_SECONDARY: "http://127.0.0.2:9/",
  };
  AgentKeyService.fromEnv(agentEnv).create(multisig);

  let readMemberCalls = 0;
  const runtime = await createApp(
    loadConfig({
      PORT: "38099",
      RPC_URL: "http://127.0.0.1:9/",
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
        RPC_URL: "http://127.0.0.1:9/",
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

test("AG-21: pause and every agent write route enforce strict per-session and per-squadron limits BEFORE any outbound membership read while pause stays reachable under shared-peer flood", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-ag21-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ownMultisig1 = "11111111111111111111111111111112";
  const createKey = Keypair.generate();
  const ownMultisig2 = squads.getMultisigPda({ createKey: createKey.publicKey })[0].toBase58();
  const ownMultisig3 = "SysvarRent111111111111111111111111111111111";
  const victimMultisig = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const attacker = makeWallet();
  const victim = makeWallet();

  const agentEnv = {
    AGENT_KEY_SECRET: randomBytes(32).toString("hex"),
    AGENT_KEYS_DIR: join(dir, "keys"),
    AGENT_SQUADRONS: `${ownMultisig1},${ownMultisig2},${ownMultisig3},${victimMultisig}`,
    READ_RPC_SECONDARY: "http://127.0.0.2:9/",
    AGENT_WRITE_RATE_MAX: "3",
    AGENT_WRITE_SESSION_RATE_MAX: "5",
    AGENT_PAUSE_RATE_MAX: "15",
    AGENT_PAUSE_SESSION_RATE_MAX: "30",
  };
  const keySvc = AgentKeyService.fromEnv(agentEnv);
  keySvc.create(ownMultisig1);
  const issued = keySvc.create(ownMultisig2);
  keySvc.create(ownMultisig3);
  keySvc.create(victimMultisig);

  // The two successful duties writes require an actual Squads account,
  // a matching pair of receipts and a separate balance read for the issued key.
  const svm = makeSvm();
  setupMultisig(svm, { createKey, members: [
    { key: new PublicKey(attacker.address), permissions: squads.types.Permissions.all() },
    { key: new PublicKey(issued.key.address), permissions: squads.types.Permissions.fromPermissions([squads.types.Permission.Initiate]) },
  ] });
  const local = localRpc(svm);
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected operation in read-only fixture"); };
  const verifiedReads: string[][] = [];
  const rentReads: { address: string; slot?: number | undefined }[] = [];
  let readMemberCalls = 0;
  const runtime = await createApp(
    loadConfig({
      PORT: "38098",
      RPC_URL: "http://127.0.0.1:9/",
      DATABASE_PATH: ":memory:",
      SIWS_ORIGIN: "https://treasury.example",
      RATE_LIMIT_MAX: "120",
      SESSION_RATE_LIMIT_MAX: "10",
    }),
    {
      now: () => INSTANT,
      readMember: async (ms, key) => {
        readMemberCalls++;
        if (key === attacker.address && (ms === ownMultisig1 || ms === ownMultisig2 || ms === ownMultisig3)) {
          return { key, initiate: true, vote: true, execute: true };
        }
        if (key === victim.address && ms === victimMultisig) {
          return { key, initiate: true, vote: true, execute: true };
        }
        return null;
      },
      agent: {
        env: agentEnv,
        rpc: {
          ...local,
          async readVerified(addresses, options) {
            verifiedReads.push([...addresses]);
            return local.readVerified(addresses, options);
          },
          async getAccount(address, options) {
            rentReads.push({ address, slot: options?.minContextSlot });
            return local.getAccount(address, options);
          },
          getSolBalance: unexpected, getTokenBalances: unexpected, getLookupTable: unexpected,
          simulateWithDiffs: unexpected, getPriorityFee: unexpected, confirm: unexpected,
          sendAndConfirm: unexpected, readClock: unexpected,
        },
      },
    },
  );
  t.after(() => runtime.close());
  const server = createServer(runtime.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const login = async (w: ReturnType<typeof makeWallet>) => {
    const res = await fetch(`${base}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(w.proof()),
    });
    assert.equal(res.status, 200);
    return (await res.json() as { token: string }).token;
  };
  const attackerToken = await login(attacker);
  const victimToken = await login(victim);

  // 1. Exact AG-21 proof: 300 pure-pause PATCHes on ownMultisig1 hit 429 after 15 (per-session-per-squadron cap),
  // with ZERO further outbound membership reads after 15!
  const statuses = new Map<number, number>();
  for (let i = 0; i < 300; i++) {
    const res = await fetch(`${base}/v1/squadrons/${ownMultisig1}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
      body: '{"paused":true}',
    });
    await res.arrayBuffer();
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  }
  assert.equal(statuses.get(200), 15);
  assert.equal(statuses.get(429), 285);
  assert.equal(readMemberCalls, 15, "429-rejected pauses must never trigger outbound membership RPC reads");

  // 2. Per-session pause limit across all squadrons (30): 15 more on ownMultisig2 hit 30 total,
  // then ownMultisig3 immediately returns 429 with 0 outbound membership reads!
  for (let i = 0; i < 15; i++) {
    const res = await fetch(`${base}/v1/squadrons/${ownMultisig2}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
      body: '{"paused":true}',
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  }
  assert.equal(readMemberCalls, 30);
  const crossSquadPauseLimited = await fetch(`${base}/v1/squadrons/${ownMultisig3}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
    body: '{"paused":true}',
  });
  assert.equal(crossSquadPauseLimited.status, 429);
  assert.equal(readMemberCalls, 30, "per-session pause cap must reject before outbound membership read");

  // 3. Shared anonymous public bucket is exhausted, yet victim member can STILL pause victimMultisig!
  for (let i = 0; i < 120; i++) {
    await (await fetch(`${base}/v1/no-such-route`)).arrayBuffer();
  }
  assert.equal((await fetch(`${base}/v1/no-such-route`)).status, 429);
  const victimPause = await fetch(`${base}/v1/squadrons/${victimMultisig}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${victimToken}` },
    body: '{"paused":true}',
  });
  assert.equal(victimPause.status, 200);
  assert.equal((await victimPause.json() as { state: string }).state, "paused");

  // 4. Every non-pause agent write route enforces per-squadron (3) AND per-session (5) limits
  // BEFORE any outbound membership read!
  const callsBeforeWrites = readMemberCalls;
  assert.equal(verifiedReads.length, 0, "pure pauses must not read agent readiness");
  assert.equal(rentReads.length, 0);
  // 3 writes on ownMultisig1 (PUT /policy, POST /policy/signatures, POST /agent) consume squadron bucket (3/3) and session bucket (3/5).
  for (const [method, path, body] of [
    ["PUT", `/v1/squadrons/${ownMultisig1}/policy`, "{}"],
    ["POST", `/v1/squadrons/${ownMultisig1}/policy/signatures`, "{}"],
    ["POST", `/v1/squadrons/${ownMultisig1}/agent`, "{}"],
  ] as const) {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
      body,
    });
    assert.notEqual(r.status, 429);
    await r.arrayBuffer();
  }
  assert.equal(readMemberCalls, callsBeforeWrites + 3);

  // 4th write on ownMultisig1 (PATCH duties) hits per-squadron cap (3) -> 429 BEFORE readMember!
  const squadLimited = await fetch(`${base}/v1/squadrons/${ownMultisig1}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
    body: '{"duties":["watch"]}',
  });
  assert.equal(squadLimited.status, 429);
  assert.equal(readMemberCalls, callsBeforeWrites + 3, "per-squadron write limit must run before readMember");

  // The first squadron's policy request has its own verification path.
  const beforeDuties = verifiedReads.length;
  // 2 more writes on ownMultisig2 hit per-session write cap (5/5), then a 6th write on ownMultisig3 hits 429 BEFORE readMember!
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${base}/v1/squadrons/${ownMultisig2}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
      body: '{"duties":["watch"]}',
    });
    assert.equal(r.status, 200);
    const updated = await r.json() as { state: string; duties: string[] };
    assert.equal(updated.state, "paused");
    assert.deepEqual(updated.duties, ["watch"]);
  }
  assert.deepEqual(verifiedReads.slice(beforeDuties), [[ownMultisig2], [ownMultisig2]]);
  const balanceRequest = { address: issued.key.address, slot: Number(svm.getClock().slot) };
  assert.deepEqual(rentReads, [balanceRequest, balanceRequest]);
  assert.equal(readMemberCalls, callsBeforeWrites + 5);

  const sessionWriteLimited = await fetch(`${base}/v1/squadrons/${ownMultisig3}/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${attackerToken}` },
    body: "{}",
  });
  assert.equal(sessionWriteLimited.status, 429);
  assert.equal(readMemberCalls, callsBeforeWrites + 5, "per-session write limit must run before readMember");

  // 5. FIX-QA03C7 point 2: unlisted pure-pause requests through createApp do NOT touch agent:pause:* or readMember!
  const unlistedMultisig = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  const callsBeforeUnlisted = readMemberCalls;
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${base}/v1/squadrons/${unlistedMultisig}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${victimToken}` },
      body: '{"paused":true}',
    });
    assert.equal(res.status, 404);
    assert.equal(ApiErrorSchema.parse(await res.json()).error.code, "AGENT_NOT_OFFERED");
  }
  assert.equal(readMemberCalls, callsBeforeUnlisted, "unlisted pauses must trigger zero outbound membership reads");
  // Victim's agent:pause:session budget is completely untouched (can still pause victimMultisig 14 more times after the 1 earlier).
  const victimStillPauses = await fetch(`${base}/v1/squadrons/${victimMultisig}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${victimToken}` },
    body: '{"paused":true}',
  });
  assert.equal(victimStillPauses.status, 200, "unlisted pauses must not spend a listed member's pause session limit");
});
