import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { ApiErrorSchema, HealthResponseSchema, SessionResponseSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import snapshotFixture from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { vaultPda } from "@opensquadron/txcheck";
import {
  OAuthAuthorizationServerMetadataSchema,
  OAuthClientRegistrationSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokenResponseSchema,
  TOOL_NAMES,
} from "@opensquadron/contracts/agentic";
import { Auth } from "./auth.ts";
import { createApp } from "./app.ts";
import type { AppOptions } from "./app.ts";
import { decodeBase58, encodeBase58 } from "./base58.ts";
import { loadConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import { memberFromAccount, MembershipReader, SQUADS_PROGRAM_ID } from "./membership.ts";
import { Store } from "./store.ts";

const instant = Date.parse("2026-12-04T12:00:00.000Z");
const config = (overrides: NodeJS.ProcessEnv = {}) => loadConfig({ PORT: "38001", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example", ...overrides });
const wallet = generateKeyPairSync("ed25519");
const address = new PublicKey(wallet.publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toBase58();

function proof(overrides: Record<string, string> = {}, transform: (s: string) => string = (s) => s) {
  const fields = { domain: "treasury.example", address, uri: "https://treasury.example/", chain: "mainnet", nonce: randomBytes(16).toString("hex"), issued: new Date(instant).toISOString(), ...overrides };
  const message = transform(`${fields.domain} wants you to sign in with your Solana account:\n${fields.address}\n\nSign in to OpenSquadron.\n\nURI: ${fields.uri}\nVersion: 1\nChain ID: ${fields.chain}\nNonce: ${fields.nonce}\nIssued At: ${fields.issued}`);
  return { address, message, signature: encodeBase58(sign(null, Buffer.from(message), wallet.privateKey)) };
}

async function fixture(t: TestContext, options: AppOptions = {}, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "srv01-"));
  const runtime = await createApp(config(env), { now: () => instant, ...options });
  const server = createServer(runtime.app);
  const socketPath = join(dir, "http.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function call(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    const bytes = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return await new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: unknown }>((resolve, reject) => {
      const req = request({ socketPath, path, method, headers: { ...(bytes === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null }); }
          catch (error) { reject(error); }
        });
      });
      req.on("error", reject); req.end(bytes);
    });
  }
  return { ...runtime, call };
}

async function routeDirectory(t: TestContext, source: string) {
  const dir = await mkdtemp(join(tmpdir(), "srv01-routes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "added"));
  await writeFile(join(dir, "added", "index.ts"), `import express from ${JSON.stringify(import.meta.resolve("express"))};\n${source}`);
  return dir;
}

function authFixture(t: TestContext) {
  const store = new Store(":memory:"); t.after(() => store.close());
  const clock = { time: instant };
  const auth = new Auth(config(), store, async () => null, () => clock.time);
  return { store, auth, clock };
}

test("configuration validates required settings without exposing values", () => {
  assert.throws(() => loadConfig({}), /PORT.*SIWS_ORIGIN/);
  for (const env of [{ PORT: "0" }, { PORT: "1.5" }, { SIWS_ORIGIN: "http://treasury.example" }, { SIWS_ORIGIN: "https://treasury.example/path" }, { SESSION_TTL_MS: "-1" }]) assert.throws(() => config(env));
  assert.throws(() => config({ RPC_URL: "secret-invalid-url" }), (error: Error) => error.message.includes("RPC_URL") && !error.message.includes("secret-invalid-url"));
  assert.equal(config({ SIWS_ORIGIN: "http://localhost" }).siwsOrigin, "http://localhost");
});

test("base58 round-trips leading zeroes and 64-byte signatures", () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(64), Buffer.from([0, 0, 1]), randomBytes(64)]) assert.deepEqual(decodeBase58(encodeBase58(bytes)), bytes);
  assert.throws(() => decodeBase58("0"));
});

test("GET /v1/health is public and conforms to the frozen schema", async (t) => {
  const f = await fixture(t);
  const response = await f.call("/v1/health");
  assert.equal(response.status, 200);
  const health = HealthResponseSchema.parse(response.body);
  assert.equal(health.slot, null); assert.equal(health.providers[0]?.reason, "not_checked");
  assert.equal(response.headers["x-powered-by"], undefined);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("configured web origin can read and preflight bearer requests", async (t) => {
  const f = await fixture(t);
  const headers = { origin: config().siwsOrigin };
  const response = await f.call("/v1/health", "GET", undefined, headers);
  assert.equal(response.headers["access-control-allow-origin"], config().siwsOrigin);
  assert.match(response.headers.vary as string, /Origin/);
  const preflight = await f.call("/v1/session", "OPTIONS", undefined, { ...headers, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers["access-control-allow-headers"] as string, /Authorization/);
  const foreign = await f.call("/v1/health", "GET", undefined, { origin: "https://other.example" });
  assert.equal(foreign.headers["access-control-allow-origin"], undefined);
});

for (const exportStyle of ["default", "named", "factory"]) {
  test(`folder discovery serves an added ${exportStyle} router without editing core`, async (t) => {
    const declaration = exportStyle === "factory" ? "export function createRouter(core) { const router = express.Router(); router.get('/added', (_req, res) => res.json({ database: Boolean(core.store.db) })); return router; }"
      : `const router = express.Router(); router.get('/added', (_req, res) => res.json({served:true})); ${exportStyle === "default" ? "export default router;" : "export {router};"}`;
    const dir = await routeDirectory(t, declaration);
    const f = await fixture(t, { routesDirectory: dir });
    assert.deepEqual(f.mountedRoutes, ["added"]);
    const result = await f.call("/v1/added");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, exportStyle === "factory" ? { database: true } : { served: true });
  });
}

test("invalid discovered modules fail startup and release the database", async (t) => {
  const dir = await routeDirectory(t, "export const router = {};");
  const database = join(dir, "state.sqlite");
  await assert.rejects(createApp(config({ DATABASE_PATH: database }), { routesDirectory: dir }), /must export/);
  const store = new Store(database); store.close();
});

test("JSON errors, oversized bodies, unknown routes and thrown errors use ApiError", async (t) => {
  const dir = await routeDirectory(t, "export const router = express.Router(); router.get('/failure', () => { throw new Error('credential-value'); });");
  const f = await fixture(t, { routesDirectory: dir });
  for (const [path, body, status] of [["/v1/session", "{", 400], ["/v1/session", { message: "x".repeat(20_000) }, 413], ["/missing", undefined, 404], ["/v1/failure", undefined, 500]] as const) {
    const response = await f.call(path, body === undefined ? "GET" : "POST", body);
    assert.equal(response.status, status); ApiErrorSchema.parse(response.body);
    assert.ok(!JSON.stringify(response.body).includes("credential-value"));
  }
});

test("POST /v1/session exchanges an Ed25519 SIWS proof and rejects replay", async (t) => {
  const f = await fixture(t);
  const signed = proof();
  const response = await f.call("/v1/session", "POST", signed);
  assert.equal(response.status, 200);
  const session = SessionResponseSchema.parse(response.body);
  assert.equal(session.address, address);
  assert.equal(f.core.auth.authenticate(`Bearer ${session.token}`).address, address);
  const replay = await f.call("/v1/session", "POST", signed);
  assert.equal(replay.status, 401); assert.equal(ApiErrorSchema.parse(replay.body).error.code, "SIGN_IN_REPLAYED");
  const persisted = f.core.store.db.prepare("SELECT token_hash FROM sessions").get();
  assert.notEqual(persisted?.token_hash, session.token);
  assert.match(persisted?.token_hash as string, /^[a-f0-9]{64}$/);
});

const badProofs: [string, Record<string, string>, ((s: string) => string)?][] = [
  ["wrong domain", { domain: "other.example" }], ["wrong URI", { uri: "https://other.example" }],
  ["URI user info", { uri: "https://user@treasury.example" }], ["wrong chain", { chain: "devnet" }],
  ["short nonce", { nonce: "123" }], ["expired issuance", { issued: new Date(instant - 300_000).toISOString() }],
  ["future issuance", { issued: new Date(instant + 30_001).toISOString() }], ["invalid issuance", { issued: "today" }],
  ["expired proof", {}, (s) => s + `\nExpiration Time: ${new Date(instant).toISOString()}`],
  ["future not-before", {}, (s) => s + `\nNot Before: ${new Date(instant + 1).toISOString()}`],
  ["duplicate nonce", {}, (s) => s + "\nNonce: abcdefgh"], ["trailing newline", {}, (s) => s + "\n"],
  ["CRLF", {}, (s) => s.replaceAll("\n", "\r\n")], ["missing version", {}, (s) => s.replace("Version: 1\n", "")],
  ["mismatched wallet", { address: "11111111111111111111111111111111" }],
];
for (const [name, overrides, transform] of badProofs) {
  test(`SIWS refuses ${name}`, (t) => {
    const { auth } = authFixture(t);
    assert.throws(() => auth.exchange(proof(overrides, transform)), (error: HttpError) => error.status === 401);
  });
}

test("SIWS refuses altered bytes and signatures without consuming a nonce", (t) => {
  const { auth } = authFixture(t); const signed = proof();
  assert.throws(() => auth.exchange({ ...signed, message: signed.message.replace("Sign in to", "Sign into") }));
  assert.throws(() => auth.exchange({ ...signed, signature: encodeBase58(Buffer.alloc(64)) }));
  assert.equal(auth.exchange(signed).address, address);
});

test("SIWS accepts the standard format without a statement, optional fields and chain prefix", (t) => {
  const { auth } = authFixture(t);
  const signed = proof({ chain: "solana:mainnet" }, (s) => s.replace("\n\nSign in to OpenSquadron.", "") + `\nExpiration Time: ${new Date(instant + 60_000).toISOString()}\nNot Before: ${new Date(instant).toISOString()}\nRequest ID: login\nResources:\n- https://treasury.example/terms`);
  const session = auth.exchange(signed);
  assert.equal(session.address, address);
  assert.equal(session.expiresAt, instant + 60_000);
});

test("opaque sessions expire and authentication rejects malformed or unknown tokens", (t) => {
  const { auth, clock } = authFixture(t);
  const session = auth.exchange(proof());
  for (const header of [undefined, "Basic abc", "Bearer bad", `Bearer ${"x".repeat(43)}`, `Bearer ${session.token}, other`]) assert.throws(() => auth.authenticate(header));
  clock.time = session.expiresAt;
  assert.throws(() => auth.authenticate(`Bearer ${session.token}`));
});

test("SQLite persists sessions and replay protection across reopen and prunes expired records", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "srv01-db-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state", "server.sqlite");
  let store = new Store(path);
  const signed = proof(); const session = new Auth(config(), store, async () => null, () => instant).exchange(signed);
  store.close(); store = new Store(path); t.after(() => store.close());
  assert.equal((await stat(path)).mode & 0o077, 0);
  assert.equal(store.session(session.token, instant)?.address, address);
  const auth = new Auth(config(), store, async () => null, () => instant);
  assert.throws(() => auth.exchange(signed), (error: HttpError) => error.code === "SIGN_IN_REPLAYED");
  store.prune(session.expiresAt);
  assert.equal(store.session(session.token, session.expiresAt), null);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM siws_nonces").get()?.n, 0);
  assert.throws(() => new Auth(config(), store, async () => null, () => session.expiresAt).exchange(signed));
});

test("rate limiting rejects forwarded-IP bypass and resets at the window boundary", async (t) => {
  const clock = { time: instant };
  const f = await fixture(t, { now: () => clock.time }, { RATE_LIMIT_MAX: "2", RATE_LIMIT_WINDOW_MS: "1000" });
  assert.equal((await f.call("/v1/health")).status, 200);
  assert.equal((await f.call("/v1/health", "GET", undefined, { "x-forwarded-for": "1.2.3.4" })).status, 200);
  const response = await f.call("/v1/health", "GET", undefined, { "x-forwarded-for": "5.6.7.8" });
  assert.equal(response.status, 429); assert.equal(response.headers["retry-after"], "1"); ApiErrorSchema.parse(response.body);
  clock.time += 1000;
  assert.equal((await f.call("/v1/health")).status, 200);
});

test("session exchange has a stricter limit while public reads remain available", async (t) => {
  const f = await fixture(t, {}, { SESSION_RATE_LIMIT_MAX: "1" });
  assert.equal((await f.call("/v1/session", "POST", proof())).status, 200);
  assert.equal((await f.call("/v1/session", "POST", proof())).status, 429);
  assert.equal((await f.call("/v1/health")).status, 200);
});

const vectors = JSON.parse(await readFile(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as {
  cases: { name: string; input: { accountType: string; address: string; owner: string; dataHex: string }; expected: { members?: { key: string; permissions: { mask: number } }[] } }[];
};
const multisigs = vectors.cases.filter((v) => v.input.accountType === "Multisig");
const vector = multisigs[0]!;
const account = { owner: SQUADS_PROGRAM_ID, executable: false, dataB64: Buffer.from(vector.input.dataHex, "hex").toString("base64") };

test("membership decoding matches every member of both independent SDK rent-layout vectors", () => {
  assert.equal(multisigs.length, 2);
  for (const v of multisigs) {
    for (const member of v.expected.members!) {
      assert.deepEqual(memberFromAccount(v.input.address, member.key, { ...account, dataB64: Buffer.from(v.input.dataHex, "hex").toString("base64") }), {
        key: member.key, initiate: Boolean(member.permissions.mask & 1), vote: Boolean(member.permissions.mask & 2), execute: Boolean(member.permissions.mask & 4),
      }, v.name);
    }
    assert.equal(memberFromAccount(v.input.address, address, { ...account, dataB64: Buffer.from(v.input.dataHex, "hex").toString("base64") }), null);
  }
});

test("membership refuses forged owners, discriminators, PDAs, bumps, options and truncated lists", () => {
  assert.throws(() => memberFromAccount(vector.input.address, address, { ...account, owner: address }));
  assert.throws(() => memberFromAccount(vector.input.address, address, { ...account, executable: true }));
  assert.throws(() => memberFromAccount(address, address, account));
  for (const offset of [0, 94, 95, 96]) {
    const data = Buffer.from(vector.input.dataHex, "hex"); data[offset] = data[offset]! ^ 128;
    assert.throws(() => memberFromAccount(vector.input.address, address, { ...account, dataB64: data.toString("base64") }));
  }
  assert.throws(() => memberFromAccount(vector.input.address, address, { ...account, dataB64: Buffer.from(vector.input.dataHex, "hex").subarray(0, 110).toString("base64") }));
});

test("RPC membership uses confirmed reads, reports health, and fails closed on provider errors", async () => {
  const fetcher: typeof fetch = async (_url, init) => {
    assert.equal(JSON.parse(init?.body as string).method, "getAccountInfo");
    assert.equal(JSON.parse(init?.body as string).params[1].commitment, "confirmed");
    assert.ok(init?.signal); assert.equal(init?.redirect, "error");
    return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1234 }, value: { ...account, data: [account.dataB64, "base64"] } } });
  };
  const reader = new MembershipReader(config(), fetcher, () => instant);
  const member = vector.expected.members![0]!;
  assert.equal((await reader.readMember(vector.input.address, member.key))?.key, member.key);
  const health = HealthResponseSchema.parse(reader.health());
  assert.equal(health.slot, 1234); assert.equal(health.providers[0]?.ok, true);
  for (const failed of [async () => { throw new Error("provider-secret"); }, async () => Response.json({ error: { message: "secret" } }), async () => new Response("down", { status: 503 })]) {
    const reader = new MembershipReader(config(), failed);
    await assert.rejects(reader.readMember(vector.input.address, member.key), (error: HttpError) => error.status === 503 && !error.message.includes("secret"));
    assert.equal(reader.health().providers[0]?.ok, false);
  }
});

test("privileged routes require a session and current membership for the selected squadron on every call", async (t) => {
  let active = true; let unavailable = false; let calls = 0;
  const dir = await routeDirectory(t, `export function createRouter(core) {
    const router = express.Router();
    router.post('/squadrons/:multisig/private', core.auth.requireMember(req => req.params.multisig), (_req, res) => res.json({ address: res.locals.session.address }));
    return router;
  }`);
  const f = await fixture(t, { routesDirectory: dir, readMember: async (multisig, key) => {
    calls++; assert.equal(multisig, vector.input.address); assert.equal(key, address);
    if (unavailable) throw new Error("provider-credential");
    return active ? { key, initiate: true, vote: false, execute: false } : null;
  } });
  const path = `/v1/squadrons/${vector.input.address}/private`;
  assert.equal((await f.call(path, "POST")).status, 401); assert.equal(calls, 0);
  const session = SessionResponseSchema.parse((await f.call("/v1/session", "POST", proof())).body);
  const headers = { authorization: `Bearer ${session.token}` };
  assert.equal((await f.call(path, "POST", {}, headers)).status, 200);
  active = false;
  assert.equal((await f.call(path, "POST", {}, headers)).status, 403); assert.equal(calls, 2);
  unavailable = true;
  const response = await f.call(path, "POST", {}, headers);
  assert.equal(response.status, 503); assert.ok(!JSON.stringify(response.body).includes("provider-credential"));
  assert.equal((await f.call("/v1/squadrons/invalid/private", "POST", {}, headers)).status, 400);
});

test("mounted MCP OAuth and Streamable HTTP routers answer at '/', refuse unauthenticated calls, enforce rate limits and authorize OAuth callers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "srv01-mcp-"));
  const issuer = "http://localhost";
  const callback = "https://client.example/callback";
  const multisig = vector.input.address;
  const snapshot = SquadronSnapshotSchema.parse(snapshotFixture);
  snapshot.multisig = multisig;
  snapshot.members[0]!.key = address;
  snapshot.vaults = [{ index: 0, address: vaultPda(multisig, 0) }];
  const outbound: string[] = [];
  const runtime = await createApp(
    config({ SIWS_ORIGIN: "https://app.opensquadron.com", MCP_ISSUER: issuer, RATE_LIMIT_MAX: "40", RATE_LIMIT_WINDOW_MS: "60000" }),
    {
      routesDirectory: join(dir, "empty-routes"),
      readMember: async (ms, key) => (ms === multisig && key === address ? { key, initiate: true, vote: true, execute: true } : null),
      fetcher: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const call = Array.isArray(body) ? body[0] : body;
        outbound.push(call.method);
        assert.equal(call.method, "getBalance");
        assert.equal(call.params[0], snapshot.vaults[0]!.address);
        const result = { jsonrpc: "2.0", id: call.id, result: { context: { slot: snapshot.slot }, value: 1_000_000_000 } };
        return Response.json(Array.isArray(body) ? [result] : result);
      },
      mcp: {
        cookieKeys: [randomBytes(32).toString("hex")],
        env: {},
        readSource: {
          snapshot: async ms => { assert.equal(ms, multisig); return snapshot; },
          balances: async () => [{ holder: "vault", vaultIndex: 0, owner: snapshot.vaults[0]!.address,
            asset: { mint: "SOL", decimals: 9 }, amount: "1000000000",
            price: { source: "pyth", observedAt: Date.now(), stale: false, value: "98.75" } }],
          positions: async () => [], proposals: async () => [],
          health: async () => [{ check: "test", verdict: "review", title: "Review", inputs: {}, sources: [] }],
        },
      },
    },
  );
  const server = createServer(runtime.app);
  const socketPath = join(dir, "http.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const cookies = new Map<string, string>();
  async function rawCall(
    path: string,
    method = "GET",
    body?: string | URLSearchParams | Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    const isForm = body instanceof URLSearchParams;
    const bytes = body === undefined ? undefined : isForm ? body.toString() : typeof body === "string" ? body : JSON.stringify(body);
    return await new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; text: string; json: Record<string, any> }>((resolve, reject) => {
      const req = request({
        socketPath,
        path,
        method,
        headers: {
          host: "localhost",
          ...(cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
          ...(bytes === undefined ? {} : { "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json" }),
          ...headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          for (const cookie of res.headers["set-cookie"] ?? []) {
            const pair = cookie.split(";", 1)[0]!;
            const pos = pair.indexOf("=");
            cookies.set(pair.slice(0, pos), pair.slice(pos + 1));
          }
          const text = Buffer.concat(chunks).toString();
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            text,
            json: res.headers["content-type"]?.includes("application/json") && text ? JSON.parse(text) : {},
          });
        });
      });
      req.on("error", reject);
      req.end(bytes);
    });
  }

  // 1. OAuth discovery metadata answers at the README paths.
  const prm = await rawCall("/.well-known/oauth-protected-resource");
  assert.equal(prm.status, 200);
  const parsedPrm = OAuthProtectedResourceMetadataSchema.parse(prm.json);
  assert.equal(parsedPrm.resource, `${issuer}/mcp`);
  assert.deepEqual(parsedPrm.authorization_servers, [issuer]);
  assert.deepEqual(parsedPrm.scopes_supported, ["read"]);

  const asMeta = await rawCall("/.well-known/oauth-authorization-server");
  assert.equal(asMeta.status, 200);
  const parsedAs = OAuthAuthorizationServerMetadataSchema.parse(asMeta.json);
  assert.equal(parsedAs.issuer, issuer);
  assert.deepEqual(parsedAs.scopes_supported, ["read", "write"]);

  // 2. GET /mcp returns 405 and unauthenticated POST /mcp tool calls are refused with 401 + WWW-Authenticate.
  const getMcp = await rawCall("/mcp", "GET");
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.allow, "POST");

  const mcpHeaders = { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
  const toolCall = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_squadrons", arguments: {} } };
  const unauth = await rawCall("/mcp", "POST", toolCall, mcpHeaders);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers["www-authenticate"], `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="read"`);
  assert.equal(unauth.json.error, "invalid_token");

  const badBearer = await rawCall("/mcp", "POST", toolCall, { ...mcpHeaders, authorization: `Bearer ${"a".repeat(40)}` });
  assert.equal(badBearer.status, 401);
  assert.equal(badBearer.headers["www-authenticate"], unauth.headers["www-authenticate"]);

  // 3. Full OAuth 2.1 flow (including form-encoded /oauth/token) yields a bearer token that answers tools/list and tools/call.
  const reg = await rawCall("/oauth/register", "POST", { redirect_uris: [callback], client_name: "Connector test" }, { origin: issuer });
  assert.equal(reg.status, 201, reg.text);
  const client = OAuthClientRegistrationSchema.parse(reg.json);
  const verifier = randomBytes(32).toString("base64url");
  const authParams = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: callback,
    response_type: "code",
    scope: "read",
    resource: `${issuer}/mcp`,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: "st-1",
  });
  const authorize = await rawCall(`/oauth/authorize?${authParams}`);
  assert.equal(authorize.status, 303, authorize.text);
  const interactionPath = authorize.headers.location!;
  const page = await rawCall(interactionPath);
  assert.equal(page.status, 200);
  const csrf = /data-csrf="([A-Za-z0-9_-]+)"/.exec(page.text)![1]!;
  const challenge = await rawCall(`${interactionPath}/challenge`, "POST", { csrf, address, multisig }, { origin: issuer });
  assert.equal(challenge.status, 200, challenge.text);
  const message = challenge.json.message as string;
  const sig = encodeBase58(sign(null, Buffer.from(message), wallet.privateKey));
  const completed = await rawCall(`${interactionPath}/complete`, "POST", { csrf, proof: { address, message, signature: sig } }, { origin: issuer });
  assert.equal(completed.status, 200, completed.text);
  const resumed = await rawCall(completed.json.redirect as string);
  assert.equal(resumed.status, 303);
  const code = new URL(resumed.headers.location!, issuer).searchParams.get("code")!;
  const tokenRes = await rawCall("/oauth/token", "POST", new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: client.client_id,
    redirect_uri: callback,
    code_verifier: verifier,
    resource: `${issuer}/mcp`,
  }));
  assert.equal(tokenRes.status, 200, tokenRes.text);
  const token = OAuthTokenResponseSchema.parse(tokenRes.json);

  const authHeaders = { ...mcpHeaders, authorization: `Bearer ${token.access_token}` };
  const listed = await rawCall("/mcp", "POST", { jsonrpc: "2.0", id: 2, method: "tools/list" }, authHeaders);
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.json.result.tools.map((tool: { name: string }) => tool.name), TOOL_NAMES);

  const called = await rawCall("/mcp", "POST", toolCall, authHeaders);
  assert.equal(called.status, 200, called.text);
  assert.notEqual(called.json.result.isError, true);
  assert.equal(called.json.result.structuredContent.squadrons[0].multisig, multisig);
  assert.equal(called.json.result.structuredContent.squadrons[0].health, "warn");
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const response = await rawCall("/mcp", "POST", { ...toolCall, params: { name, arguments: { multisig, ...args } } }, authHeaders);
    assert.equal(response.status, 200);
    return response.json.result;
  }
  assert.equal((await tool("get_treasury")).structuredContent.navUsd, "98.75");
  assert.ok((await tool("check_compliance")).structuredContent.evaluations.some((row: {rule: string}) => row.rule === "threshold"));
  const draft = await tool("draft_transfer", { mint: "SOL", amount: "0.04", to: snapshot.members[1]!.key });
  assert.equal(draft.structuredContent.submitWith, "wallet");
  assert.equal(draft.structuredContent.actions[0].amount, "0.04");
  assert.match(draft.structuredContent.link, /\/draft#d=[A-Za-z0-9_-]+&expiresAt=\d+$/);
  const confirmCode = draft._meta["opensquadron/confirmCode"];
  assert.ok(confirmCode && !JSON.stringify(draft.content).includes(confirmCode) && !JSON.stringify(draft.structuredContent).includes(confirmCode));
  assert.equal((await tool("submit_proposal", { draftId: draft.structuredContent.draftId, confirmCode })).isError, true);
  assert.equal((await tool("get_treasury", { multisig: address })).isError, true);
  assert.deepEqual(outbound, ["getBalance"]);

  // Malformed JSON sent to authenticated /mcp returns JSON-RPC -32700 (not core's ApiError).
  const badJson = await rawCall("/mcp", "POST", "{", authHeaders);
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, -32700);
});

test("core rate limiter gates mounted MCP and OAuth routes with ApiError 429 and ignores X-Forwarded-For", async (t) => {
  const f = await fixture(t, { routesDirectory: join(tmpdir(), "nonexistent-routes-dir-fix-srv") }, { RATE_LIMIT_MAX: "2", RATE_LIMIT_WINDOW_MS: "60000" });
  assert.equal((await f.call("/.well-known/oauth-protected-resource")).status, 200);
  const unauth = await f.call("/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
    accept: "application/json, text/event-stream",
    "x-forwarded-for": "1.2.3.4",
  });
  assert.equal(unauth.status, 401);
  const limited = await f.call("/mcp", "POST", { jsonrpc: "2.0", id: 2, method: "tools/list" }, {
    accept: "application/json, text/event-stream",
    "x-forwarded-for": "5.6.7.8",
  });
  assert.equal(limited.status, 429);
  assert.equal(ApiErrorSchema.parse(limited.body).error.code, "RATE_LIMITED");
});

test("mcp-host live-check uses domain.mcp from docs/decisions/owner.json and contains no pages.dev host", async () => {
  const owner = JSON.parse(await readFile(new URL("../../../../docs/decisions/owner.json", import.meta.url), "utf8")) as {
    decisions: { key: string; answer?: { mcp?: string; host?: string } }[];
  };
  const domain = owner.decisions.find((d) => d.key === "domain")?.answer;
  assert.equal(domain?.mcp, "mcp.opensquadron.com");
  const liveCheck = await readFile(new URL("../mcp-host/endpoint/live-check.ts", import.meta.url), "utf8");
  assert.ok(!liveCheck.includes("pages.dev"), "live-check.ts must not reference pages.dev");
  assert.ok(liveCheck.includes("docs/decisions/owner.json"), "live-check.ts must read domain.mcp from owner.json");
  assert.ok(liveCheck.includes(domain!.mcp!), "live-check.ts must name domain.mcp");
});
