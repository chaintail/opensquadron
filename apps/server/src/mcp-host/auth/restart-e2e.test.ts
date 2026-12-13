/**
 * Gap #10: Real booted-server OAuth/OIDC & remote MCP lifecycle across process restarts.
 *
 * Spawns the real unmodified `apps/server/src/core/index.ts` child process across three full
 * OS process lifecycles backed by on-disk SQLite and two loopback LiteSVM RPC servers, verifying:
 *   (a) existing OAuth access/refresh tokens and JWKS survive SIGTERM + restart,
 *   (b) a pre-restart MCP draft confirmation code succeeds once after restart and rejects replay,
 *   (c) removing the member on-chain on LiteSVM immediately denies `/mcp` tool calls, and
 *   (d) `DELETE /v1/mcp/clients/:id` revokes the grant permanently across a second restart.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import {
  OAuthAuthorizationServerMetadataSchema,
  OAuthClientRegistrationSchema,
  OAuthTokenResponseSchema,
  parseDraftFragment,
} from "@opensquadron/contracts/agentic";
import { advance, makeSvm, requireSuccess, sendV0, setupMultisig } from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import { encodeBase58 } from "../../core/base58.ts";
import { startLoopbackLiteSvmRpc } from "../../core/testsupport/litesvm-rpc.ts";

const serverEntry = new URL("../../core/index.ts", import.meta.url).pathname;
const CALLBACK_URI = "https://client.example/callback";

interface TestWallet {
  keypair: Keypair;
  address: string;
  signMessage(message: string): string;
}

function makeWallet(): TestWallet {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  return {
    keypair,
    address: keypair.publicKey.toBase58(),
    signMessage(message: string): string {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
  };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr === "object");
  probe.close();
  await once(probe, "close");
  return addr.port;
}

interface ChildHandle {
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
  killHard(): Promise<void>;
}

async function startServerProcess(env: NodeJS.ProcessEnv): Promise<ChildHandle> {
  const child = spawn(process.execPath, [serverEntry], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  await new Promise<void>((resolve, reject) => {
    const check = () => { if (stdout.includes("OpenSquadron server listening.")) resolve(); };
    child.stdout.on("data", check);
    void exited.then(([code, signal]) => {
      reject(new Error(`Server exited (${String(code)}/${String(signal)}) before listening.\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
  return {
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const [code, signal] = await exited;
      return { code, signal, stderr };
    },
    async killHard() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
}

class CookieClient {
  readonly #origin: string;
  readonly #cookies = new Map<string, string>();
  constructor(origin: string) { this.#origin = origin; }

  async call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    const url = path.startsWith("http") ? path : `${this.#origin}${path}`;
    const headers: Record<string, string> = { ...extra };
    if (this.#cookies.size > 0) {
      headers.cookie = [...this.#cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    let payload: string | undefined;
    if (body instanceof URLSearchParams) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      payload = body.toString();
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload, redirect: "manual" });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const pair = raw.split(";", 1)[0]!;
      const eq = pair.indexOf("=");
      if (eq > 0) this.#cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    const json = contentType.includes("application/json") && text ? (JSON.parse(text) as Record<string, any>) : null;
    return { status: res.status, headers: res.headers, text, json };
  }
}

async function signInSiws(origin: string, wallet: TestWallet): Promise<string> {
  const now = Date.now();
  const expiration = now + 600_000;
  const host = new URL(origin).host;
  const message = [
    `${host} wants you to sign in with your Solana account:`,
    wallet.address,
    "",
    "Sign in to OpenSquadron for this tab.",
    "",
    `URI: ${origin}/`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${randomBytes(16).toString("hex")}`,
    `Issued At: ${new Date(now).toISOString()}`,
    `Expiration Time: ${new Date(expiration).toISOString()}`,
  ].join("\n");
  const res = await fetch(`${origin}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: wallet.address, message, signature: wallet.signMessage(message) }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return (JSON.parse(text) as { token: string }).token;
}

function executeConfigAction(
  svm: Svm,
  squad: TestMultisig,
  executor: Keypair,
  action: multisig.types.ConfigAction,
): void {
  const msAccount = multisig.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0];
  const txIndex = BigInt(msAccount.transactionIndex.toString()) + 1n;
  const createIx = multisig.instructions.configTransactionCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    creator: executor.publicKey,
    actions: [action],
  });
  const proposeIx = multisig.instructions.proposalCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    creator: executor.publicKey,
  });
  const approveIx = multisig.instructions.proposalApprove({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    member: executor.publicKey,
  });
  const execIx = multisig.instructions.configTransactionExecute({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    member: executor.publicKey,
    rentPayer: executor.publicKey,
  });
  requireSuccess(sendV0(svm, executor, [executor], [createIx, proposeIx, approveIx, execIx]));
  advance(svm, { slots: 2n, secs: 2n });
}

test("Gap #10: OAuth tokens, JWKS, one-time MCP confirmation codes, live membership revocation, and grant deletion persist across SIGTERM restarts", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gap10-mcp-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "opensquadron.sqlite");
  const keysDir = join(dir, "keys");
  const keyMaterial = randomBytes(32).toString("base64");

  const member1 = makeWallet();
  const member2 = makeWallet();
  const recipient = Keypair.generate().publicKey.toBase58();

  const svm = makeSvm();
  svm.airdrop(member1.keypair.publicKey, 2_000_000_000n);
  svm.airdrop(member2.keypair.publicKey, 2_000_000_000n);
  const squad = setupMultisig(svm, {
    member: member1.keypair,
    threshold: 1,
    timeLock: 0,
    members: [
      { key: member1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: member2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
    ],
  });
  const multisigAddr = squad.multisigPda.toBase58();
  svm.airdrop(squad.vaultPda, 10_000_000_000n);

  const rpc = await startLoopbackLiteSvmRpc(svm);
  t.after(() => rpc.close());

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    HOST: "127.0.0.1",
    PORT: String(port),
    SIWS_ORIGIN: `${origin}/`,
    DATABASE_PATH: dbPath,
    RPC_URL: rpc.primaryUrl,
    READ_RPC_SECONDARY: rpc.secondaryUrl,
    AGENT_SQUADRONS: multisigAddr,
    AGENT_KEY_SECRET: keyMaterial,
    AGENT_KEYS_DIR: keysDir,
  };

  let running: ChildHandle | undefined;
  t.after(async () => { await running?.killHard(); });

  const mcpCall = async (accessToken: string, body: Record<string, unknown>) => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const json = res.headers.get("content-type")?.includes("application/json") && text
      ? (JSON.parse(text) as Record<string, any>)
      : null;
    return { status: res.status, text, json };
  };

  // ==================== BOOT #1 ====================
  running = await startServerProcess(env);

  // 1. Complete SIWS login for member1 (used for agent creation and /v1/mcp/clients management).
  const sessionToken = await signInSiws(origin, member1);

  // Create an Initiate-only agent key and register it on-chain so OAuth `read write` scope is authorized.
  const createAgentRes = await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({ label: "MCP restart test agent", duties: ["watch"] }),
  });
  const createAgentText = await createAgentRes.text();
  assert.equal(createAgentRes.status, 201, createAgentText);
  const agentKey = (JSON.parse(createAgentText) as { agent: { key: string } }).agent.key;
  executeConfigAction(svm, squad, member1.keypair, {
    __kind: "AddMember",
    newMember: {
      key: new PublicKey(agentKey),
      permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]),
    },
  });
  svm.airdrop(new PublicKey(agentKey), 1_000_000_000n);

  // 2. Discover OAuth metadata (auth server + protected resource).
  const metaRes = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  assert.equal(metaRes.status, 200);
  const metadata = OAuthAuthorizationServerMetadataSchema.parse(await metaRes.json());
  assert.equal(metadata.issuer, origin);

  // 3. Complete full OAuth 2.1 PKCE authorization flow over real HTTP.
  const oauth = new CookieClient(origin);
  const regReply = await oauth.call("/oauth/register", "POST", {
    redirect_uris: [CALLBACK_URI],
    client_name: "Restart E2E Client",
  });
  assert.equal(regReply.status, 201, regReply.text);
  const registration = OAuthClientRegistrationSchema.parse(regReply.json);

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authParams = new URLSearchParams({
    client_id: registration.client_id,
    redirect_uri: CALLBACK_URI,
    response_type: "code",
    scope: "read write",
    resource: `${origin}/mcp`,
    code_challenge_method: "S256",
    code_challenge: challenge,
    state: "restart-e2e-state",
  });
  const authStart = await oauth.call(`/oauth/authorize?${authParams.toString()}`);
  assert.equal(authStart.status, 303, authStart.text);
  const interactionPath = authStart.headers.get("location")!;
  assert.ok(interactionPath);

  const page = await oauth.call(interactionPath);
  assert.equal(page.status, 200, page.text);
  const csrf = /data-csrf="([A-Za-z0-9_-]+)"/.exec(page.text)?.[1];
  assert.ok(csrf, "Missing CSRF token on interaction page");

  const challengeReply = await oauth.call(
    `${interactionPath}/challenge`,
    "POST",
    { csrf, address: member1.address, multisig: multisigAddr },
    { origin },
  );
  assert.equal(challengeReply.status, 200, challengeReply.text);
  const siwsMessage = challengeReply.json!.message as string;

  const completeReply = await oauth.call(
    `${interactionPath}/complete`,
    "POST",
    { csrf, proof: { address: member1.address, message: siwsMessage, signature: member1.signMessage(siwsMessage) } },
    { origin },
  );
  assert.equal(completeReply.status, 200, completeReply.text);
  const resumeReply = await oauth.call(completeReply.json!.redirect as string);
  assert.equal(resumeReply.status, 303, resumeReply.text);
  const callbackUrl = new URL(resumeReply.headers.get("location")!);
  assert.equal(callbackUrl.origin + callbackUrl.pathname, CALLBACK_URI);
  assert.equal(callbackUrl.searchParams.get("state"), "restart-e2e-state");
  const authCode = callbackUrl.searchParams.get("code")!;
  assert.ok(authCode);

  const tokenReply = await oauth.call(
    "/oauth/token",
    "POST",
    new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      client_id: registration.client_id,
      redirect_uri: CALLBACK_URI,
      code_verifier: verifier,
      resource: `${origin}/mcp`,
    }),
  );
  assert.equal(tokenReply.status, 200, tokenReply.text);
  const initialTokens = OAuthTokenResponseSchema.parse(tokenReply.json);
  assert.ok(initialTokens.refresh_token);

  // 4. Create an MCP transfer draft before restart and capture its one-time confirmation code.
  const draftCall = await mcpCall(initialTokens.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "draft_transfer",
      arguments: { multisig: multisigAddr, to: recipient, mint: "SOL", amount: "1" },
    },
  });
  assert.equal(draftCall.status, 200, draftCall.text);
  assert.equal(draftCall.json?.result?.isError, undefined, draftCall.text);
  const draftId = draftCall.json!.result.structuredContent.draftId as string;
  const confirmCode = draftCall.json!.result._meta["opensquadron/confirmCode"] as string;
  assert.ok(draftId && confirmCode);
  assert.ok(!JSON.stringify(draftCall.json!.result.structuredContent).includes(confirmCode));

  // 5. Stop server #1 cleanly with SIGTERM and capture persisted JWKS & cookie keys from SQLite.
  const stop1 = await running.stop();
  running = undefined;
  assert.equal(stop1.signal, null);
  assert.equal(stop1.code, 0, stop1.stderr);

  const readPersistedAuthKeys = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const jwksRow = db.prepare("SELECT value FROM mcp_auth_settings WHERE id = 'jwks'").get() as { value: string } | undefined;
      const cookieRow = db.prepare("SELECT value FROM mcp_host_settings WHERE id = 'cookie_keys'").get() as { value: string } | undefined;
      assert.ok(jwksRow?.value, "Persisted JWKS row must exist");
      assert.ok(cookieRow?.value, "Persisted cookie_keys row must exist");
      return { jwks: JSON.parse(jwksRow.value), cookieKeys: JSON.parse(cookieRow.value) };
    } finally {
      db.close();
    }
  };
  const persistedKeys1 = readPersistedAuthKeys();

  // ==================== BOOT #2 (RESTART ON SAME SQLITE) ====================
  running = await startServerProcess(env);

  // (a) Persisted JWKS/cookie keys, existing access token, and refresh token remain valid after restart.
  assert.deepEqual(readPersistedAuthKeys(), persistedKeys1, "JWKS and cookie keys must persist identically across restarts");

  const toolsAfterRestart = await mcpCall(initialTokens.access_token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.equal(toolsAfterRestart.status, 200, toolsAfterRestart.text);
  assert.ok(Array.isArray(toolsAfterRestart.json?.result?.tools) && toolsAfterRestart.json!.result.tools.length >= 10);

  const refreshedReply = await oauth.call(
    "/oauth/token",
    "POST",
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: registration.client_id,
      refresh_token: initialTokens.refresh_token!,
      resource: `${origin}/mcp`,
    }),
  );
  assert.equal(refreshedReply.status, 200, refreshedReply.text);
  const rotatedTokens = OAuthTokenResponseSchema.parse(refreshedReply.json);
  assert.ok(rotatedTokens.refresh_token);
  assert.notEqual(rotatedTokens.refresh_token, initialTokens.refresh_token);

  // (b) Pre-restart confirmation code succeeds ONCE and rejects replay!
  const confirmOnce = await mcpCall(rotatedTokens.access_token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "submit_proposal", arguments: { multisig: multisigAddr, draftId, confirmCode } },
  });
  assert.equal(confirmOnce.status, 200, confirmOnce.text);
  assert.equal(confirmOnce.json?.result?.isError, undefined, confirmOnce.text);
  const submitResult = confirmOnce.json!.result.structuredContent as { outcome: string; link: string };
  assert.equal(submitResult.outcome, "openInApp");
  const parsedDraft = parseDraftFragment(new URL(submitResult.link).hash);
  assert.deepEqual(parsedDraft, {
    tool: "draft_transfer",
    args: { multisig: multisigAddr, to: recipient, mint: "SOL", amount: "1" },
  });

  const confirmReplay = await mcpCall(rotatedTokens.access_token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "submit_proposal", arguments: { multisig: multisigAddr, draftId, confirmCode } },
  });
  assert.equal(confirmReplay.status, 200, confirmReplay.text);
  assert.equal(confirmReplay.json?.result?.isError, true, "Replayed confirmation code must be rejected");

  // (c) Removing the member on LiteSVM immediately denies `/mcp` tool calls.
  const beforeRemoval = await mcpCall(rotatedTokens.access_token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "list_proposals", arguments: { multisig: multisigAddr } },
  });
  assert.equal(beforeRemoval.status, 200, beforeRemoval.text);
  assert.equal(beforeRemoval.json?.result?.isError, undefined, beforeRemoval.text);

  executeConfigAction(svm, squad, member2.keypair, { __kind: "RemoveMember", oldMember: member1.keypair.publicKey });

  const afterRemoval = await mcpCall(rotatedTokens.access_token, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "list_proposals", arguments: { multisig: multisigAddr } },
  });
  assert.equal(afterRemoval.status, 200, afterRemoval.text);
  assert.equal(afterRemoval.json?.result?.isError, true, "Removed member must be immediately denied on /mcp");

  // (d) Revoke the grant via member management API and confirm revocation persists across a second restart.
  const clientsBefore = await fetch(`${origin}/v1/mcp/clients`, {
    headers: { authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(clientsBefore.status, 200);
  const listedBefore = await clientsBefore.json() as { clientId: string }[];
  assert.equal(listedBefore.length, 1);
  assert.equal(listedBefore[0]!.clientId, registration.client_id);

  const revokeRes = await fetch(`${origin}/v1/mcp/clients/${registration.client_id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(revokeRes.status, 204);

  const stop2 = await running.stop();
  running = undefined;
  assert.equal(stop2.signal, null);
  assert.equal(stop2.code, 0, stop2.stderr);

  // ==================== BOOT #3 (SECOND RESTART AFTER REVOCATION) ====================
  running = await startServerProcess(env);

  const deniedAfterRevoke = await mcpCall(rotatedTokens.access_token, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/list",
  });
  assert.equal(deniedAfterRevoke.status, 401, deniedAfterRevoke.text);

  const refreshAfterRevoke = await oauth.call(
    "/oauth/token",
    "POST",
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: registration.client_id,
      refresh_token: rotatedTokens.refresh_token!,
      resource: `${origin}/mcp`,
    }),
  );
  assert.equal(refreshAfterRevoke.status, 400, refreshAfterRevoke.text);

  const clientsAfter = await fetch(`${origin}/v1/mcp/clients`, {
    headers: { authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(clientsAfter.status, 200);
  assert.deepEqual(await clientsAfter.json(), []);

  const stop3 = await running.stop();
  running = undefined;
  assert.equal(stop3.signal, null);
  assert.equal(stop3.code, 0, stop3.stderr);
});
