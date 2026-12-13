import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import express from "express";
import { PublicKey } from "@solana/web3.js";
import {
  McpPrincipalSchema, OAuthAuthorizationServerMetadataSchema, OAuthClientRegistrationSchema,
  OAuthProtectedResourceMetadataSchema, OAuthTokenResponseSchema, parseDraftFragment,
} from "@opensquadron/contracts/agentic";
import type { AgentView, DraftCard, McpPrincipal, OAuthTokenResponse } from "@opensquadron/contracts/agentic";
import type { MemberPermissions } from "@opensquadron/contracts";
import { Auth } from "../../core/auth.ts";
import { encodeBase58 } from "../../core/base58.ts";
import { loadConfig } from "../../core/config.ts";
import { Store } from "../../core/store.ts";
import { createAccess } from "./access.ts";
import { createMcpAuth, McpAuthError } from "./index.ts";
import { AuthStore, digest } from "./store.ts";
import { ConfirmCodeStore } from "./confirm.ts";

const issuer = "http://localhost";
const callback = "https://client.example/callback";
const wallet = generateKeyPairSync("ed25519");
const key = new PublicKey(wallet.publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toBase58();
const multisig = new PublicKey(randomBytes(32)).toBase58();
const agentKey = new PublicKey(randomBytes(32)).toBase58();
const otherSquadron = new PublicKey(randomBytes(32)).toBase58();
const permission = (address: string): MemberPermissions => ({ key: address, initiate: true, vote: address === key, execute: address === key });
const principal: McpPrincipal = { key, scopes: ["read", "write"], mode: "oauth" };
const makeCard = (now = Date.now()): DraftCard => ({
  kind: "draft", draftId: "reviewed-draft", multisig, vaultIndex: 0,
  request: { tool: "draft_transfer", args: { multisig, to: agentKey, mint: "SOL", amount: "1.000000001" } },
  actions: [], verdict: "pass", findings: [], submitWith: "agent", link: "https://treasury.example/", expiresAt: now + 300_000, observedAt: now,
});

interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: Record<string, any> }

async function rig(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "mcp02-"));
  const coreStore = new Store(":memory:");
  const config = loadConfig({ PORT: "38001", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example" });
  const state = { member: true, active: true, chainMember: true, elevated: false, unavailable: false };
  const readMember = async (squadron: string, address: string) => {
    if (state.unavailable) throw new Error("private provider details");
    if (squadron !== multisig) return null;
    if (address === key) return state.member ? permission(key) : null;
    if (address === agentKey && state.chainMember) return { ...permission(agentKey), vote: state.elevated };
    return null;
  };
  const readAgent = async (): Promise<AgentView | null> => state.active ? ({
    multisig, key: agentKey, state: "active", label: "Treasury", duties: ["watch"], mode: "rule", provider: "none",
    proposalsCreated: 0, rentLamports: "1000000", createdAt: Date.now(),
  }) : null;
  const core = { config, store: coreStore, auth: new Auth(config, coreStore, readMember) };
  const host = createMcpAuth(core, { issuer, cookieKeys: [randomBytes(32).toString("hex")], readMember, readAgent });
  const app = express(); app.use(host.router);
  const server = createServer(app);
  const socketPath = join(directory, "http.sock");
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    coreStore.close(); await rm(directory, { recursive: true, force: true });
  });
  function client() {
    const cookies = new Map<string, string>();
    return async function call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}): Promise<Reply> {
      const data = body === undefined ? undefined : body instanceof URLSearchParams ? body.toString() : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = request({ socketPath, method, path, headers: {
          host: "localhost", ...(["/oauth/token", "/oauth/revoke"].includes(path) ? {} : { origin: issuer }), cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(data === undefined ? {} : { "content-type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" }), ...extra,
        } }, res => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            for (const cookie of res.headers["set-cookie"] ?? []) {
              const pair = cookie.split(";", 1)[0]!; const position = pair.indexOf("=");
              cookies.set(pair.slice(0, position), pair.slice(position + 1));
            }
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, headers: res.headers, text, json: res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : {} });
          });
        });
        req.on("error", reject); req.end(data);
      });
    };
  }
  const call = client();
  async function registered() {
    const response = await call("/oauth/register", "POST", { redirect_uris: [callback], client_name: "Treasury client" });
    assert.equal(response.status, 201, response.text);
    return OAuthClientRegistrationSchema.parse(response.json);
  }
  async function start(scope = "read write", client?: Awaited<ReturnType<typeof registered>>) {
    const registration = client ?? await registered();
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({ client_id: registration.client_id, redirect_uri: callback, response_type: "code", scope,
      resource: `${issuer}/mcp`, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), state: "client-csrf-state" });
    const response = await call(`/oauth/authorize?${params}`);
    assert.equal(response.status, 303, response.text);
    const path = response.headers.location!;
    const page = await call(path);
    assert.equal(page.status, 200, page.text);
    const csrf = /data-csrf="([A-Za-z0-9_-]+)"/.exec(page.text)![1]!;
    return { registration, verifier, params, path, csrf, page };
  }
  async function authorized(scope = "read write", client?: Awaited<ReturnType<typeof registered>>) {
    const flow = await start(scope, client);
    const challenge = await call(`${flow.path}/challenge`, "POST", { csrf: flow.csrf, address: key, multisig });
    assert.equal(challenge.status, 200, challenge.text);
    const message = challenge.json.message as string;
    const proof = { address: key, message, signature: encodeBase58(sign(null, Buffer.from(message), wallet.privateKey)) };
    const completed = await call(`${flow.path}/complete`, "POST", { csrf: flow.csrf, proof });
    assert.equal(completed.status, 200, completed.text);
    const resumed = await call(completed.json.redirect as string);
    assert.equal(resumed.status, 303, resumed.text);
    const target = new URL(resumed.headers.location!, issuer);
    assert.equal(target.origin + target.pathname, callback);
    assert.equal(target.searchParams.get("state"), "client-csrf-state");
    assert.equal(target.searchParams.get("error"), null, target.href);
    const code = target.searchParams.get("code")!;
    const tokenBody = new URLSearchParams({ grant_type: "authorization_code", code, client_id: flow.registration.client_id,
      redirect_uri: callback, code_verifier: flow.verifier, resource: `${issuer}/mcp` });
    return { ...flow, proof, code, tokenBody };
  }
  async function tokens(scope = "read write", client?: Awaited<ReturnType<typeof registered>>) {
    const flow = await authorized(scope, client);
    const response = await call("/oauth/token", "POST", flow.tokenBody);
    assert.equal(response.status, 200, response.text);
    return { ...flow, token: OAuthTokenResponseSchema.parse(response.json) };
  }
  return { app, readMember, host, coreStore, state, call, client, registered, start, authorized, tokens };
}

test("OAuth acceptance: discovery, wallet login, PKCE, member-bound access, rotation and revocation", async t => {
  const r = await rig(t);
  const resource = OAuthProtectedResourceMetadataSchema.parse((await r.call("/.well-known/oauth-protected-resource")).json);
  const authorization = OAuthAuthorizationServerMetadataSchema.parse((await r.call("/.well-known/oauth-authorization-server")).json);
  assert.deepEqual(resource.scopes_supported, ["read"]);
  assert.deepEqual(authorization.scopes_supported, ["read", "write"]);
  assert.equal(r.host.challenge, `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="read"`);
  const flow = await r.tokens();
  assert.equal(flow.token.token_type, "Bearer");
  const authenticated = McpPrincipalSchema.parse(await r.host.authenticate(`Bearer ${flow.token.access_token}`));
  assert.deepEqual(authenticated, principal);
  await r.host.assertAccess(authenticated, multisig, "write");
  await assert.rejects(r.host.assertAccess(authenticated, otherSquadron, "read"), /not a member/);
  const reuseCode = await r.call("/oauth/token", "POST", flow.tokenBody);
  assert.equal(reuseCode.status, 400);
  // Code reuse revokes its grant; get an independent connection for refresh rotation.
  const fresh = await r.tokens();
  const refreshBody = new URLSearchParams({ grant_type: "refresh_token", client_id: fresh.registration.client_id, refresh_token: fresh.token.refresh_token! });
  const rotated = await r.call("/oauth/token", "POST", refreshBody);
  assert.equal(rotated.status, 200, rotated.text);
  const refreshed = OAuthTokenResponseSchema.parse(rotated.json);
  assert.notEqual(refreshed.refresh_token, fresh.token.refresh_token);
  const reuseRefresh = await r.call("/oauth/token", "POST", refreshBody);
  assert.equal(reuseRefresh.status, 400, reuseRefresh.text);
  await assert.rejects(r.host.authenticate(`Bearer ${refreshed.access_token}`), /Connect your wallet/);
  const revocable = await r.tokens("read");
  const revoked = await r.call("/oauth/revoke", "POST", new URLSearchParams({ client_id: revocable.registration.client_id, token: revocable.token.access_token }));
  assert.equal(revoked.status, 200, revoked.text);
  await assert.rejects(r.host.authenticate(`Bearer ${revocable.token.access_token}`), /Connect your wallet/);
});

test("a read grant stays read on refresh and a returning client must still obtain explicit consent", async t => {
  const r = await rig(t);
  const flow = await r.tokens("read");
  assert.equal(flow.token.scope, "read");
  const refresh = new URLSearchParams({ grant_type: "refresh_token", client_id: flow.registration.client_id,
    refresh_token: flow.token.refresh_token!, scope: "read write" });
  const denied = await r.call("/oauth/token", "POST", refresh);
  assert.equal(denied.status, 400);
  assert.equal(denied.json.error, "invalid_scope");
  refresh.delete("scope");
  const rotated = await r.call("/oauth/token", "POST", refresh);
  assert.equal(rotated.status, 200);
  assert.equal(OAuthTokenResponseSchema.parse(rotated.json).scope, "read");
  const again = await r.start("read write", flow.registration);
  assert.match(again.page.text, /Allow proposal access/);
  assert.equal(r.coreStore.db.prepare("SELECT COUNT(*) AS n FROM mcp_grants").get()?.n, 1);
});

test("declining a fresh or pending request returns state, consumes consent and prevents a late grant", async t => {
  const r = await rig(t);
  for (const pending of [false, true]) {
    const { path, csrf } = await r.start("read");
    const url = `${path}/complete`;
    const decline = { csrf, decision: "deny" };
    assert.equal((await r.call(url, "POST", { ...decline, csrf: "wrong" })).status, 403);
    assert.equal((await r.call(url, "POST", decline, { origin: "https://wrong.example" })).status, 403);
    assert.equal((await r.call(url, "POST", { ...decline, proof: {} })).status, 400);
    assert.equal((await r.call(url, "POST", { csrf, decision: "approve" })).status, 400);
    const message = pending ? (await r.call(`${path}/challenge`, "POST", { csrf, address: key, multisig })).json.message as string : "";
    const response = await r.call(url, "POST", decline);
    assert.equal(response.status, 200);
    const resume = new URL(response.json.redirect, issuer);
    assert.equal(resume.origin, issuer);
    assert.match(resume.pathname, /^\/oauth\/authorize\//);
    const resumed = await r.call(response.json.redirect);
    assert.equal(resumed.status, 303);
    const target = new URL(resumed.headers.location!);
    assert.equal(target.origin + target.pathname, callback);
    assert.equal(target.searchParams.get("state"), "client-csrf-state");
    assert.equal(target.searchParams.get("error"), "access_denied");
    assert.equal(target.searchParams.has("code"), false);
    if (pending) {
      const proof = { address: key, message, signature: encodeBase58(sign(null, Buffer.from(message), wallet.privateKey)) };
      assert.ok((await r.call(url, "POST", { csrf, proof })).status >= 400);
    }
    for (const table of ["mcp_login", "mcp_grants", "mcp_activity", "sessions"]) {
      assert.equal(r.coreStore.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
    }
  }
});

test("write scope is refused without a stored active, on-chain, Initiate-only agent", async t => {
  const r = await rig(t);
  for (const fault of ["active", "chainMember", "elevated"] as const) {
    r.state.active = true; r.state.chainMember = true; r.state.elevated = false;
    r.state[fault] = fault === "elevated";
    const flow = await r.start();
    const reply = await r.call(`${flow.path}/challenge`, "POST", { csrf: flow.csrf, address: key, multisig });
    assert.equal(reply.status, 403, `${fault}: ${reply.text}`);
    assert.equal(reply.json.error, "insufficient_scope");
    assert.match(reply.json.error_description, /Reconnect with Read permission only/);
  }
  r.state.active = false; r.state.elevated = false;
  const read = await r.tokens("read");
  assert.deepEqual((await r.host.authenticate(`Bearer ${read.token.access_token}`)).scopes, ["read"]);
});

test("wallet consent names the app, requested scopes, wallet review and wallet-wide removal", async t => {
  const r = await rig(t);
  for (const scope of ["read", "write", "read write"]) {
    const { page, registration } = await r.start(scope);
    const html = page.text;
    assert.ok(html.includes("Treasury client"));
    assert.ok(html.includes(new URL(callback).origin));
    assert.ok(!html.includes(callback));
    assert.ok(html.includes('id="cancel"'));
    assert.ok(html.includes(registration.client_id.slice(0, 5) + "…" + registration.client_id.slice(-5)));
    assert.match(html, /access to one squadron/);
    assert.equal(html.includes("<strong>Read</strong>"), scope.includes("read"));
    assert.equal(html.includes("prepare drafts"), scope.includes("read"));
    assert.equal(html.includes("<strong>Propose (write)</strong>"), scope.includes("write"));
    assert.equal(html.includes("after you confirm it"), scope.includes("write"));
    assert.match(html, /Built-in drafts open in OpenSquadron for wallet review/);
    assert.match(html, /Signing in creates no proposal/);
    assert.match(html, /Only members can approve and execute/);
    assert.match(html, /hold <strong>Remove<\/strong>/);
    assert.match(html, /every squadron for this wallet/);
  }
});

test("write eligibility and wallet membership are rechecked before tokens, refresh, and every resource call", async t => {
  const r = await rig(t);
  const pending = await r.authorized();
  r.state.active = false;
  assert.equal((await r.call("/oauth/token", "POST", pending.tokenBody)).status, 400);
  r.state.active = true;
  const flow = await r.tokens();
  r.state.member = false;
  await assert.rejects(r.host.assertAccess(principal, multisig, "read"), /not a member/);
  r.state.member = true; r.state.active = false;
  await assert.rejects(r.host.assertAccess(principal, multisig, "write"), /active agent/);
  const reply = await r.call("/oauth/token", "POST", new URLSearchParams({ grant_type: "refresh_token", client_id: flow.registration.client_id, refresh_token: flow.token.refresh_token! }));
  assert.equal(reply.status, 400, reply.text);
});

test("OAuth refuses implicit flow, plain or missing PKCE, unknown scopes, wrong audience and unregistered redirects", async t => {
  const r = await rig(t);
  const registration = await r.registered();
  const valid = { client_id: registration.client_id, redirect_uri: callback, response_type: "code", scope: "read", code_challenge_method: "S256", code_challenge: randomBytes(32).toString("base64url") };
  for (const change of [{ response_type: "token" }, { code_challenge_method: "plain" }, { code_challenge: "" }, { scope: "admin" }, { resource: "https://elsewhere.example/mcp" }, { redirect_uri: "https://attacker.example/" }]) {
    const reply = await r.call(`/oauth/authorize?${new URLSearchParams(Object.entries({ ...valid, ...change }).filter((entry): entry is [string, string] => typeof entry[1] === "string"))}`);
    const target = reply.headers.location ? new URL(reply.headers.location, issuer) : undefined;
    assert.ok(reply.status >= 400 || (target?.searchParams.has("error") || new URLSearchParams(target?.hash.slice(1)).has("error")), JSON.stringify({ change, status: reply.status, location: reply.headers.location }));
    assert.ok(!reply.headers.location?.startsWith("https://attacker.example/"));
  }
  await assert.rejects(r.host.authenticate(undefined), /Connect your wallet/);
});

test("PKCE verifier, client, redirect and resource are checked at code exchange", async t => {
  const r = await rig(t);
  for (const [field, value] of [["code_verifier", randomBytes(32).toString("base64url")], ["client_id", "unknown"], ["redirect_uri", "https://attacker.example/"], ["resource", "https://other.example/mcp"]]) {
    const flow = await r.authorized("read");
    flow.tokenBody.set(field!, value!);
    const reply = await r.call("/oauth/token", "POST", flow.tokenBody);
    assert.ok(reply.status >= 400, `${field}: ${reply.text}`);
  }
});

test("login proof is bound to the interaction, CSRF, origin, wallet, exact bytes and nonce", async t => {
  const r = await rig(t);
  const a = await r.start("read");
  const payload = { csrf: a.csrf, address: key, multisig };
  assert.equal((await r.call(`${a.path}/challenge`, "POST", payload, { origin: "https://attacker.example" })).status, 403);
  assert.equal((await r.call(`${a.path}/challenge`, "POST", { ...payload, csrf: "wrong" })).status, 403);
  assert.equal((await r.client()(`${a.path}/challenge`, "POST", payload)).status, 400);
  const challenge = await r.call(`${a.path}/challenge`, "POST", payload);
  const message = challenge.json.message as string;
  const proof = { address: key, message, signature: encodeBase58(sign(null, Buffer.from(message), wallet.privateKey)) };
  for (const changed of [{ ...proof, message: `${message}\n` }, { ...proof, address: agentKey }, { ...proof, signature: encodeBase58(randomBytes(64)) }]) {
    const reply = await r.call(`${a.path}/complete`, "POST", { csrf: a.csrf, proof: changed });
    assert.equal(reply.status, 401, reply.text);
  }
  const completed = await r.call(`${a.path}/complete`, "POST", { csrf: a.csrf, proof });
  assert.equal(completed.status, 200, completed.text);
  assert.equal((await r.call(`${a.path}/complete`, "POST", { csrf: a.csrf, proof })).status, 403);
  assert.equal(r.coreStore.db.prepare("SELECT count(*) AS n FROM sessions").get()!.n, 0);
  const b = await r.start("read");
  assert.equal((await r.call(`${b.path}/complete`, "POST", { csrf: b.csrf, proof })).status, 401);
});

test("confirmation codes occur only in metadata and are bound to immutable draft bytes, wallet, mode and squadron", async t => {
  const r = await rig(t);
  const result = await r.host.draftResult(principal, makeCard());
  const code = result._meta["opensquadron/confirmCode"];
  const draftId = result._meta["opensquadron/draftId"];
  assert.ok(!JSON.stringify({ content: result.content, structuredContent: result.structuredContent }).includes(code));
  const row = r.coreStore.db.prepare("SELECT * FROM mcp_confirm WHERE id = ?").get(draftId)!;
  assert.ok(!JSON.stringify(row).includes(code)); assert.equal(row.code_hash, digest(code));
  result.structuredContent.request.args.multisig = otherSquadron;
  const codes = new ConfirmCodeStore(new AuthStore(r.coreStore.db));
  const input = { multisig, draftId, confirmCode: code };
  for (const [who, value] of [
    [principal, { ...input, confirmCode: randomBytes(32).toString("base64url") }],
    [{ ...principal, key: agentKey }, input], [{ ...principal, mode: "local" }, input],
    [principal, { ...input, multisig: otherSquadron }], [{ ...principal, scopes: ["read"] }, input],
  ] as const) assert.throws(() => codes.consume(who as McpPrincipal, value), /confirmation/);
  assert.deepEqual(codes.consume(principal, input), makeCard().request);
  assert.throws(() => codes.consume(principal, input), /confirmation/);
});

test("concurrent confirmations submit once, keep exact amounts, and never retry a failed submission", async t => {
  const r = await rig(t);
  const result = await r.host.draftResult(principal, makeCard());
  const input = { multisig, draftId: result._meta["opensquadron/draftId"], confirmCode: result._meta["opensquadron/confirmCode"] };
  let calls = 0;
  const submit = async (draft: typeof result.structuredContent.request) => {
    calls++; assert.deepEqual(draft, makeCard().request);
    return { outcome: "proposed" as const, multisig, link: "https://treasury.example/proposal/1" };
  };
  const settled = await Promise.allSettled([r.host.submitConfirmed(principal, input, submit), r.host.submitConfirmed(principal, input, submit)]);
  assert.equal(calls, 1); assert.equal(settled.filter(r => r.status === "fulfilled").length, 1);
  const failed = await r.host.draftResult(principal, makeCard());
  const failedInput = { multisig, draftId: failed._meta["opensquadron/draftId"], confirmCode: failed._meta["opensquadron/confirmCode"] };
  await assert.rejects(r.host.submitConfirmed(principal, failedInput, async () => { throw new Error("submission failed"); }), /submission failed/);
  await assert.rejects(r.host.submitConfirmed(principal, failedInput, submit), /confirmation/);
  assert.equal(calls, 1);
});

test("expired or corrupted confirmations fail; independent drafts do not replace one another", () => {
  const db = new Store(":memory:");
  let clock = Date.now();
  try {
    const store = new AuthStore(db.db, () => clock);
    const confirmations = new ConfirmCodeStore(store);
    const first = confirmations.draftResult(principal, makeCard(clock));
    const second = confirmations.draftResult(principal, makeCard(clock));
    const input = (result: typeof first) => ({ multisig, draftId: result._meta["opensquadron/draftId"], confirmCode: result._meta["opensquadron/confirmCode"] });
    db.db.prepare("UPDATE mcp_confirm SET request = ? WHERE id = ?").run("{}", first._meta["opensquadron/draftId"]);
    assert.throws(() => confirmations.consume(principal, input(first)), /confirmation/);
    clock += 300_000;
    assert.throws(() => confirmations.consume(principal, input(second)), /confirmation/);
  } finally { db.close(); }
});

test("agent removal opens the exact draft in the app; missing write scope and lost membership cannot submit", async t => {
  const r = await rig(t);
  const result = await r.host.draftResult(principal, makeCard());
  const input = { multisig, draftId: result._meta["opensquadron/draftId"], confirmCode: result._meta["opensquadron/confirmCode"] };
  let calls = 0;
  const submit = async () => { calls++; return { outcome: "proposed" as const, multisig, link: callback }; };
  await assert.rejects(r.host.submitConfirmed({ ...principal, scopes: ["read"] }, input, submit), /Write permission/);
  r.state.member = false;
  await assert.rejects(r.host.submitConfirmed(principal, input, submit), /not a member/);
  r.state.member = true; r.state.active = false;
  const fallback = await r.host.submitConfirmed(principal, input, submit);
  assert.equal(fallback.outcome, "openInApp"); assert.equal(calls, 0);
  assert.deepEqual(parseDraftFragment(new URL(fallback.link).hash), makeCard().request);
  assert.ok(!JSON.stringify(fallback).includes(input.confirmCode));
});

test("provider outages fail closed without disclosing provider internals", async t => {
  const r = await rig(t);
  r.state.unavailable = true;
  await assert.rejects(r.host.assertAccess(principal, multisig, "read"), error => error instanceof McpAuthError && error.status === 503 && !error.message.includes("private"));
});

test("login page escapes client text, blocks framing and inline scripts, and serves Wallet Standard code locally", async t => {
  const r = await rig(t);
  const flow = await r.start("read");
  assert.match(String(flow.page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.match(String(flow.page.headers["content-security-policy"]), /script-src 'self'/);
  const styles = /<style>([\s\S]+?)<\/style>/.exec(flow.page.text)![1]!;
  const hash = createHash("sha256").update(styles).digest("base64");
  assert.ok(String(flow.page.headers["content-security-policy"]).includes(`style-src 'sha256-${hash}'`));
  assert.equal(flow.page.headers["referrer-policy"], "no-referrer");
  assert.equal(flow.page.headers["cache-control"], "no-store");
  const script = await r.call("/oauth/assets/login.js");
  assert.equal(script.status, 200);
  assert.match(script.text, /solana:signIn/); assert.match(script.text, /solana:signMessage/);
  const { loginPage } = await import("./page.ts");
  const page = loginPage("uid", "csrf", '<script>alert("x")</script>', ["read"]);
  assert.ok(!page.includes('<script>alert("x")</script>'));
  assert.ok(page.includes("&lt;script&gt;"));
});

test("client registration refuses insecure callbacks and unknown metadata without fetching client URLs", async t => {
  const r = await rig(t);
  for (const body of [{ redirect_uris: ["http://attacker.example/callback"] }, { redirect_uris: ["https://client.example/#fragment"] },
    { redirect_uris: [callback], token_endpoint_auth_method: "client_secret_post" }, { redirect_uris: [callback], client_uri: "https://attacker.example/" }]) {
    assert.equal((await r.call("/oauth/register", "POST", body)).status, 400);
  }
});

test("SQLite adapter preserves expiry, consume markers, indexes, keys, and grant revocation across instances", async () => {
  const db = new Store(":memory:");
  let now = Date.now();
  try {
    const a = new AuthStore(db.db, () => now);
    const token = a.adapter("RefreshToken");
    await token.upsert("token", { uid: "uid", userCode: "user-code", grantId: "grant" }, 60);
    const b = new AuthStore(db.db, () => now);
    assert.deepEqual(b.jwks(), a.jwks());
    await b.adapter("RefreshToken").consume("token");
    assert.ok((await token.findByUid("uid"))?.consumed);
    assert.ok(await token.findByUserCode("user-code"));
    await assert.rejects(token.consume("token"), /already consumed/);
    await token.revokeByGrantId("grant"); assert.equal(await token.find("token"), undefined);
    await token.upsert("expired", {}, 1); now += 1000;
    assert.equal(await token.find("expired"), undefined);
    a.prune();
  } finally { db.close(); }
});

test("login script executes both Wallet Standard signIn and signMessage output shapes", async () => {
  const script = await readFile(new URL("./login.js", import.meta.url), "utf8");
  for (const modern of [true, false]) {
    let click: (() => Promise<void>) | undefined;
    let destination: string | undefined;
    const status = { textContent: "" };
    const account = { address: key, chains: ["solana:mainnet"] };
    const message = "Sign in to OpenSquadron.";
    const signature = sign(null, Buffer.from(message), wallet.privateKey);
    const output = { signedMessage: new TextEncoder().encode(message), signature };
    const walletApi = {
      name: "Solana wallet",
      features: {
        "standard:connect": { connect: async () => ({ accounts: [account] }) },
        ...(modern ? { "solana:signIn": { signIn: async () => [{ ...output, account }] } }
          : { "solana:signMessage": { signMessage: async () => [output] } }),
      },
    };
    const nodes: Record<string, unknown> = {
      main: { dataset: { uid: "interaction", csrf: "csrf" } }, "#status": status,
      "#wallet": { value: "0", append() {}, querySelector() {} }, "#multisig": { value: multisig },
      "#cancel": { disabled: false, addEventListener() {} },
      "#connect": { disabled: false, addEventListener(_name: string, listener: () => Promise<void>) { click = listener; } },
    };
    const paths: string[] = [];
    runInNewContext(script, {
      document: { querySelector: (selector: string) => nodes[selector], createElement: () => ({}) },
      window: { addEventListener() {}, dispatchEvent: (event: Event & { detail: { register: (wallet: unknown) => void } }) => event.detail.register(walletApi) },
      Event, TextEncoder, TextDecoder, URL,
      location: { origin: issuer, assign: (value: string) => { destination = value; } },
      fetch: async (path: string, init: RequestInit) => {
        paths.push(path);
        const input = JSON.parse(init.body as string);
        assert.equal(input.csrf, "csrf");
        if (path.endsWith("/challenge")) {
          assert.equal(input.address, key); assert.equal(input.multisig, multisig);
          return { ok: true, json: async () => ({ input: {}, message }) };
        }
        assert.deepEqual(input.proof, { address: key, message, signature: encodeBase58(signature) });
        return { ok: true, json: async () => ({ redirect: "/oauth/authorize/resume" }) };
      },
    });
    assert.ok(click);
    await click();
    assert.equal(destination, `${issuer}/oauth/authorize/resume`, `${modern}: ${status.textContent}`);
    assert.equal(paths.length, 2);
  }
});

test("wallet sessions see their own apps, consent times and calls, then revoke all grants for one app", async t => {
  const r = await rig(t);
  const path = "/v1/mcp/clients";
  const started = Date.now();
  const own = (wallet: string) => ({ authorization: "Bearer " +
    r.coreStore.issueSession(wallet, randomBytes(12).toString("hex"), started + 30_000, started + 60_000)!.token });
  const session = own(key);
  const unrelated = own(agentKey);
  assert.equal((await r.call(path)).status, 401);
  assert.deepEqual((await r.call(path, "GET", undefined, session)).json, []);
  const first = await r.tokens("read write");
  const id = first.registration.client_id;
  const second = await r.tokens("read", first.registration);
  const another = await r.tokens("read");
  const bearer = "Bearer " + first.token.access_token;
  const app = await r.host.connection(bearer);
  assert.equal(app.binding.multisig, multisig);
  assert.equal((await r.call(path, "GET", undefined, { authorization: bearer })).status, 401);
  const mine = await r.call(path, "GET", undefined, session);
  assert.equal(mine.status, 200);
  assert.equal(mine.headers["cache-control"], "no-store");
  assert.equal(mine.json.length, 2);
  assert.equal(mine.json[0].clientId, another.registration.client_id);
  assert.deepEqual(mine.json[1], { clientId: id, key, name: "Treasury client", scopes: ["read", "write"], mode: "oauth",
    pairedAt: mine.json[1].pairedAt, lastCallAt: null });
  assert(mine.json[1].pairedAt >= started && mine.json[1].pairedAt <= Date.now());
  assert.deepEqual((await r.call(path, "GET", undefined, unrelated)).json, []);
  const target = path + "/" + id;
  assert.equal((await r.call(target, "DELETE")).status, 401);
  assert.equal((await r.call(target, "DELETE", undefined, unrelated)).status, 204);
  app.binding.recordCall();
  const updated = await r.call(path, "GET", undefined, session);
  assert(updated.json[1].lastCallAt >= mine.json[1].pairedAt);
  assert.equal(updated.json[0].lastCallAt, null);
  r.state.member = false;
  assert.equal((await r.call(target, "DELETE", undefined, session)).status, 204);
  assert.throws(() => app.binding.assertCurrent(), /Connect your wallet/);
  assert.throws(() => app.binding.recordCall(), /Connect your wallet/);
  r.state.member = true;
  for (const flow of [first, second]) {
    await assert.rejects(r.host.authenticate("Bearer " + flow.token.access_token), /Connect your wallet/);
    const refresh = new URLSearchParams({ grant_type: "refresh_token", client_id: id, refresh_token: flow.token.refresh_token! });
    assert.equal((await r.call("/oauth/token", "POST", refresh)).status, 400);
  }
  assert.equal((await r.call(target, "DELETE", undefined, session)).status, 204);
  await r.host.authenticate("Bearer " + another.token.access_token);
  assert.deepEqual((await r.call(path, "GET", undefined, session)).json, [mine.json[0]]);
});

test("a draft stays tied to one app connection even for two clients of the same member", async t => {
  const r = await rig(t);
  const first = await r.host.connection("Bearer " + (await r.tokens()).token.access_token);
  const other = await r.host.connection("Bearer " + (await r.tokens()).token.access_token);
  const result = await r.host.draftResult(first.principal, makeCard(), first.binding);
  const input = { multisig, draftId: result._meta["opensquadron/draftId"], confirmCode: result._meta["opensquadron/confirmCode"] };
  let calls = 0;
  const submit = async () => { calls++; return { outcome: "proposed" as const, multisig, link: callback }; };
  await assert.rejects(r.host.submitConfirmed(other.principal, input, submit, other.binding), /confirmation/);
  assert.equal(calls, 0);
  await r.host.submitConfirmed(first.principal, input, submit, first.binding);
  assert.equal(calls, 1);
});

test("legacy OAuth grants without activity metadata remain manageable and stop appearing on expiry", async t => {
  const r = await rig(t);
  const first = await r.tokens("read");
  const session = r.coreStore.issueSession(key, "fixture", Date.now() + 60_000, Date.now() + 60_000)!;
  const list = () => r.call("/v1/mcp/clients", "GET", undefined, { authorization: "Bearer " + session.token });
  r.coreStore.db.prepare("DELETE FROM mcp_activity").run();
  const legacy = (await list()).json;
  assert.equal(legacy[0].clientId, first.registration.client_id);
  assert(legacy[0].pairedAt > 0 && legacy[0].pairedAt <= Date.now());
  const connection = await r.host.connection("Bearer " + first.token.access_token);
  connection.binding.recordCall();
  assert((await list()).json[0].lastCallAt >= legacy[0].pairedAt);
  r.coreStore.db.prepare("UPDATE mcp_oauth SET expires_at = 1 WHERE model = 'Grant'").run();
  assert.deepEqual((await list()).json, []);
  assert.throws(() => connection.binding.recordCall(), /Connect your wallet/);
});

test("real OAuth, remote tool transport and the member management API agree on one grant", async t => {
  const r = await rig(t);
  const { createAuthenticatedMcpEndpoint } = await import("../endpoint/index.ts");
  const { proofHandlers } = await import("../endpoint/test-support.ts");
  const localRow = { multisig, threshold: 2, memberCount: 3, pendingCount: 1, health: "ok" as const };
  const unused = async (): Promise<never> => { throw new Error("Unexpected draft"); };
  const services = {
    ...proofHandlers(),
    list_squadrons: async () => ({ structuredContent: { squadrons: [localRow, { ...localRow, multisig: otherSquadron }] } }),
    draft_transfer: unused, draft_swap: unused, draft_perp_order: unused, submitProposal: unused,
  };
  r.app.use(createAuthenticatedMcpEndpoint({ auth: r.host, services, readMember: r.readMember, origin: issuer }));
  const auth = await r.tokens("read");
  const session = r.coreStore.issueSession(key, "manage", Date.now() + 60_000, Date.now() + 60_000)!;
  const headers = { authorization: "Bearer " + session.token };
  const clients = () => r.call("/v1/mcp/clients", "GET", undefined, headers);
  const send = (request: unknown) => r.call("/mcp", "POST", request, {
    accept: "application/json, text/event-stream", authorization: "Bearer " + auth.token.access_token,
  });
  const list = await send({ id: 1, jsonrpc: "2.0", method: "tools/list" });
  assert.equal(list.status, 200);
  assert.equal(list.json.result.tools.length, 13);
  assert.equal((await clients()).json[0].lastCallAt, null);
  const query = { id: 2, jsonrpc: "2.0", method: "tools/call", params: { name: "list_squadrons", arguments: {} } };
  const result = await send(query);
  assert.deepEqual(result.json.result.structuredContent, { squadrons: [localRow] });
  assert(!result.text.includes(otherSquadron));
  assert((await clients()).json[0].lastCallAt > 0);
  r.state.member = false;
  assert.equal((await send(query)).json.result.isError, true);
  assert.equal((await r.call("/v1/mcp/clients/" + auth.registration.client_id, "DELETE", undefined, headers)).status, 204);
  assert.equal((await send(query)).status, 401);
  assert.deepEqual((await clients()).json, []);
});

test("a wallet-only card keeps its consent and deadline even with an active agent", async t => {
  const r = await rig(t);
  const expiresAt = Date.now() + 45_000;
  const result = await r.host.draftResult(principal, { ...makeCard(), submitWith: "wallet", expiresAt });
  const input = { multisig, draftId: result._meta["opensquadron/draftId"], confirmCode: result._meta["opensquadron/confirmCode"] };
  const never = async (): Promise<never> => { throw new Error("A wallet draft must not reach an agent"); };
  result.structuredContent.submitWith = "agent";
  const reply = await r.host.submitConfirmed(principal, input, never);
  assert.equal(reply.outcome, "openInApp");
  const url = new URL(reply.link);
  assert.equal(url.search, "");
  assert.deepEqual(parseDraftFragment(url.hash), makeCard().request);
  assert.equal(new URLSearchParams(url.hash.slice(1)).get("expiresAt"), String(expiresAt));
  await assert.rejects(r.host.submitConfirmed(principal, input, never), /confirmation/);
});

test("older connections upgrade once and preserve unexpired drafts as wallet-only", async () => {
  const db = new Store(":memory:");
  try {
    db.db.exec(`CREATE TABLE mcp_confirm (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, principal TEXT NOT NULL, mode TEXT NOT NULL, multisig TEXT NOT NULL,
      request TEXT NOT NULL, request_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;`);
    db.db.prepare("INSERT INTO mcp_confirm VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("old", "hash", key, "oauth", multisig, "{}", "hash", Date.now() + 30_000);
    new AuthStore(db.db);
    new AuthStore(db.db);
    assert.equal(db.db.prepare("SELECT submit_with FROM mcp_confirm WHERE id = 'old'").get()?.submit_with, "wallet");
  } finally { db.close(); }
});
