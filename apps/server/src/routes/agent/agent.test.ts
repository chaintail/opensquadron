/**
 * Offline HTTP route tests for `apps/server/src/routes/agent/**`:
 * - Folder auto-discovery via `createApp`.
 * - Policy GET/PUT (public read, member session + Ed25519 signature + version checks).
 * - Agent GET/POST/PATCH (pause, resume, duties, runNow).
 * - Auth enforcement: run-now, list runs and run detail are refused without a signed-in member of that squadron.
 * - Pagination (`limit`, `before`, newest first) and validation errors.
 * - Rate limits (`429` with `Retry-After` and `ApiError`) for writes and `runNow`.
 * - Clean startup when `AGENT_KEY_SECRET` is absent (read routes work, mutations return 503).
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TestContext } from "node:test";
import express from "express";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type {
  AccountInfo, Address, InnerPlan, MarketData, RpcClient, Sig, SignatureStatus, ValuedBalance,
} from "@opensquadron/contracts";
import { ApiErrorSchema, BriefingSchema, SessionResponseSchema } from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentRunRecordSchema, AgentViewSchema, PolicySchema, agentMemo,
} from "@opensquadron/contracts/agentic";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@opensquadron/agent";
import type { SwapPlanRequest } from "@opensquadron/agent";
import { policySigningMessage, preparePolicy } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadSquadron } from "@opensquadron/squads";
import { advance, makeSvm, setupMultisig } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import { createApp } from "../../core/app.ts";
import type { CoreServices } from "../../core/app.ts";
import { Auth } from "../../core/auth.ts";
import { encodeBase58 } from "../../core/base58.ts";
import { loadConfig } from "../../core/config.ts";
import { HttpError, errorHandler, notFound } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import { AgentKeyService, ServerSecret } from "../../agent-host/keys/index.ts";
import { createAgentHost } from "../../agent-host/runner/index.ts";
import {
  AGENT_NOT_OFFERED_CODE,
  AGENT_NOT_OFFERED_MESSAGE,
  AGENT_NOT_OFFERED_STATUS,
  AgentStateViewSchema,
  DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS,
  DEFAULT_PAUSE_RESERVED_RPC_BUDGET,
  DEFAULT_RUN_NOW_SQUADRON_RATE_MAX,
  PendingPolicyStateResponseSchema,
  PolicyApprovalResponseSchema,
  createAgentRouter,
  createRouter,
} from "./index.ts";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();
const THIN_MINT = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (3 * 31 + i * 7) % 256)).toBase58();
const THIN_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (5 * 31 + i * 7) % 256)).toBase58();

const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "agt02-route-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeWallet() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  const address = keypair.publicKey.toBase58();
  return {
    keypair,
    address,
    signMessage(message: string): Sig {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
    siwsProof(nowMs = NOW) {
      const nonce = randomBytes(16).toString("hex");
      const message = `treasury.example wants you to sign in with your Solana account:\n${address}\n\nSign in to OpenSquadron.\n\nURI: https://treasury.example/\nVersion: 1\nChain ID: mainnet\nNonce: ${nonce}\nIssued At: ${new Date(nowMs).toISOString()}`;
      return { address, message, signature: encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey)) };
    },
  };
}

function makeLocalRpc(svm: Svm) {
  const sent: { sig: Sig; txB64: string }[] = [];
  const statuses = new Map<Sig, SignatureStatus>();
  const readAccount = (address: Address): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, dataB64: a.data.toString("base64"), slot: Number(svm.getClock().slot) }
      : null;
  };
  const rpc = {
    endpoint: "http://local-rpc-1.test",
    async getAccount(address: Address) { return readAccount(address); },
    async getAccounts(addresses: Address[]) { return addresses.map(readAccount); },
    async readVerified(addresses: Address[]) {
      const accounts = addresses.map(readAccount);
      const receipts = accounts.flatMap((a) =>
        a
          ? [{
              address: a.address,
              slot: a.slot,
              dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex"),
            }]
          : [],
      );
      return { accounts, read: { accounts: receipts, endpoints: ["http://local-rpc-1.test", "http://local-rpc-2.test"] as [string, string], match: true } };
    },
    async getProgramAccounts(_programId: Address, filters: readonly ({ memcmp: { offset: number; bytesB58: string } } | { dataSize: number })[]) {
      const sl = accountFilters("SpendingLimit")[0]!;
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) return [];
      throw new Error("Proposal GPA disabled on local harness");
    },
    async getLatestBlockhash() {
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999, slot: Number(svm.getClock().slot) };
    },
    async simulate(txB64: string) {
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, "base64"));
        const meta = result.meta();
        return { err: "err" in result ? result.toString() : null, logs: meta.logs(), unitsConsumed: Math.max(1, Number(meta.computeUnitsConsumed())), slot: Number(svm.getClock().slot) };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
    async send(txB64: string): Promise<Sig> {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
      const sig = encodeBase58(tx.signatures[0]!);
      const res = svm.sendTransaction(tx);
      const slot = Number(svm.getClock().slot);
      advance(svm);
      if ("err" in res) {
        statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: res.toString() });
        throw new Error(`Send failed: ${res.toString()}`);
      }
      sent.push({ sig, txB64 });
      statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: null });
      return sig;
    },
    async getSignatureStatuses(sigs: Sig[]) { return sigs.map((s) => statuses.get(s) ?? null); },
  } as unknown as RpcClient;
  return { rpc, sent };
}

function makeCoinGecko(nowRef: () => number): MarketData {
  const prices: Record<string, string> = { SOL: "150", [USDC_MINT]: "1", [THIN_MINT]: "0.02" };
  const reserves: Record<string, string> = { [WRAPPED_SOL_MINT]: "40000000", [THIN_MINT]: "400000" };
  return {
    id: "coingecko",
    async prices(mints) {
      const t = nowRef();
      return Object.fromEntries(mints.flatMap((m) => prices[m] ? [[m, { value: prices[m]!, source: "coingecko" as const, observedAt: t, sourceAt: t - 5_000, stale: false, endpoint: "/api/v3/simple/price" }]] : []));
    },
    async pools(mint) {
      const reserve = reserves[mint];
      if (!reserve) return [];
      return [{ pool: mint === THIN_MINT ? THIN_POOL : SOL_POOL, dex: "raydium", baseMint: mint, quoteMint: USDC_MINT, reserveUsd: reserve, volume24hUsd: "1000000", source: "coingecko" as const, observedAt: nowRef() - 5_000 }];
    },
    async history() { return []; },
    async tokenInfo() { return { flags: [] }; },
  };
}

async function swapPlanner(r: SwapPlanRequest): Promise<InnerPlan> {
  return {
    vaultIndex: r.env.vaultIndex,
    instructions: [{
      programId: SWAP_PROGRAM,
      keys: [
        { pubkey: r.env.vault, isSigner: true, isWritable: true },
        { pubkey: THIN_POOL, isSigner: false, isWritable: true },
      ],
      dataB64: Buffer.from(`swap:${r.sellAmount}:${r.minBuyAmount}`).toString("base64"),
    }],
    lookupTables: [],
    ephemeralSigners: 0,
    actions: [{
      kind: "swap",
      sell: r.sell,
      buy: r.buy,
      sellAmount: fromRaw(r.sellAmount, r.sell.decimals),
      minBuyAmount: fromRaw(r.minBuyAmount, r.buy.decimals),
      route: "raydium",
    }],
  };
}

async function signPolicy(multisigAddr: Address, signer: ReturnType<typeof makeWallet>, overrides: Partial<PolicyBody> = {}): Promise<Policy> {
  const body: PolicyBody = {
    version: 1,
    monthlySpendUsd: "10000",
    minRunwayMonths: 6,
    maxSingleAssetPct: 40,
    maxExecutionDiscountBps: 300,
    maxProviderSpreadBps: 100,
    maxPoolImpactBps: 100,
    hedgeBandPct: [{ symbol: "SOL", min: 0, max: 100 }],
    maxLeverage: "3",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap"] },
    ...overrides,
  };
  const { hash, message } = await preparePolicy(multisigAddr, body);
  return { ...body, hash, signedBy: signer.address, sig: signer.signMessage(message) };
}

function thinBalances(vault0: Address): ValuedBalance[] {
  return [
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "400000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "100000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: THIN_MINT, symbol: "THIN", decimals: 5 }, amount: "700000000000" },
  ];
}

async function startFixtureServer(t: TestContext, options: {
  onMembership?: () => Promise<void>;
  writeRateMax?: number;
  runNowRateMax?: number;
  noKeys?: boolean;
  threshold?: number;
  includeExtraMembers?: boolean;
  maxPolicyWritesPerMemberPerDay?: number;
  pendingPolicyTtlMs?: number;
} = {}) {
  const root = tempDir("agt02-srv-");
  const clock = { time: NOW };
  const svm = makeSvm();
  const rpcHarness = makeLocalRpc(svm);
  const member = makeWallet();
  const member2 = makeWallet();
  const initiateOnlyBot = makeWallet();
  const outsider = makeWallet();
  const otherSquadMember = makeWallet();

  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const multisigAddr = multisigPda.toBase58();
  const otherSquadron = Keypair.generate().publicKey.toBase58();

  const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));
  const keys = options.noKeys ? null : new AgentKeyService({ dir: join(root, "keys"), secret });
  const preIssued = keys ? keys.create(multisigAddr) : null;

  const squad = setupMultisig(svm, {
    member: member.keypair,
    createKey,
    threshold: options.threshold ?? 1,
    timeLock: 60,
    members: [
      { key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      ...(options.includeExtraMembers || (options.threshold && options.threshold > 1)
        ? [
            { key: member2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
            { key: initiateOnlyBot.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
          ]
        : []),
      ...(preIssued
        ? [{ key: new PublicKey(preIssued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) }]
        : []),
    ],
  });
  if (preIssued) svm.airdrop(new PublicKey(preIssued.key.address), 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);

  const config = loadConfig({ PORT: "38012", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example", RATE_LIMIT_WINDOW_MS: "60000" });
  const store = new Store(":memory:");
  const auth = new Auth(config, store, async (ms, key) => {
    await options.onMembership?.();
    if (ms === multisigAddr && key === member.address) return { key, initiate: true, vote: true, execute: true };
    if (ms === multisigAddr && key === member2.address) return { key, initiate: true, vote: true, execute: true };
    if (ms === multisigAddr && key === initiateOnlyBot.address) return { key, initiate: true, vote: false, execute: false };
    if (ms === otherSquadron && key === otherSquadMember.address) return { key, initiate: true, vote: true, execute: true };
    return null;
  }, () => clock.time);
  const core: CoreServices = { config, store, auth };

  const host = createAgentHost(core, {
    allowedSquadrons: [multisigAddr, otherSquadron],
    rpc: rpcHarness.rpc,
    keys,
    briefingsDir: join(root, "briefings"),
    ...(options.maxPolicyWritesPerMemberPerDay !== undefined
      ? { maxPolicyWritesPerMemberPerDay: options.maxPolicyWritesPerMemberPerDay }
      : {}),
    ...(options.pendingPolicyTtlMs !== undefined
      ? { pendingPolicyTtlMs: options.pendingPolicyTtlMs }
      : {}),
    source: {
      snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: preIssued ? [preIssued.key.address] : [] }),
      balances: async () => thinBalances(squad.vaultPda.toBase58()),
      positions: async () => [],
    },
    coingecko: makeCoinGecko(() => clock.time),
    swap: swapPlanner,
    now: () => clock.time,
  });

  const app = express();
  app.use(express.json({ limit: "16kb", strict: true }));
  app.post("/v1/session", (req, res) => { res.json(auth.exchange(req.body)); });
  app.use("/v1", createAgentRouter(core, host, {
    now: () => clock.time,
    writeRateMax: options.writeRateMax,
    runNowRateMax: options.runNowRateMax,
  }));
  app.use(notFound);
  app.use(errorHandler);

  const server = createServer(app);
  const socketPath = join(root, "http.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await host.close();
    store.close();
  });

  async function call(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    return await new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: unknown }>((resolve, reject) => {
      const req = request(
        { socketPath, path, method, headers: { ...(bytes === undefined ? {} : { "content-type": "application/json" }), ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      req.end(bytes);
    });
  }

  async function login(wallet: ReturnType<typeof makeWallet>): Promise<Record<string, string>> {
    const res = await call("/v1/session", "POST", wallet.siwsProof(clock.time));
    assert.equal(res.status, 200);
    const session = SessionResponseSchema.parse(res.body);
    return { authorization: `Bearer ${session.token}` };
  }

  return { call, login, clock, multisigAddr, otherSquadron, member, member2, initiateOnlyBot, outsider, otherSquadMember, preIssued, rpcHarness, host, svm, squad };
}

test("agent routes enforce member sessions on run-now, runs list and run detail, and execute three deduped runs", async (t) => {
  const f = await startFixtureServer(t);
  const memberHeaders = await f.login(f.member);
  const outsiderHeaders = await f.login(f.outsider);
  const otherSquadHeaders = await f.login(f.otherSquadMember);

  const policyPath = `/v1/squadrons/${f.multisigAddr}/policy`;
  const agentPath = `/v1/squadrons/${f.multisigAddr}/agent`;
  const runsPath = `/v1/squadrons/${f.multisigAddr}/agent/runs`;

  // Public GET policy -> 404 before storing; PUT requires member session and valid policy signature.
  assert.equal((await f.call(policyPath)).status, 404);
  const pol = await signPolicy(f.multisigAddr, f.member);
  assert.equal((await f.call(policyPath, "PUT", pol)).status, 401);
  assert.equal((await f.call(policyPath, "PUT", pol, outsiderHeaders)).status, 403);
  assert.equal((await f.call(policyPath, "PUT", pol, otherSquadHeaders)).status, 403);

  const badSigPol = { ...pol, sig: encodeBase58(Buffer.alloc(64, 1)) };
  assert.equal((await f.call(policyPath, "PUT", badSigPol, memberHeaders)).status, 403);

  const storedPol = await f.call(policyPath, "PUT", pol, memberHeaders);
  assert.equal(storedPol.status, 200);
  assert.deepEqual(PolicySchema.parse(storedPol.body), pol);
  assert.equal((await f.call(policyPath)).status, 200);
  // Repeating the same version is 409 VERSION_NOT_RISING.
  assert.equal((await f.call(policyPath, "PUT", pol, memberHeaders)).status, 409);

  // Public GET /agent returns AgentView.
  const viewRes = await f.call(agentPath);
  assert.equal(viewRes.status, 200);
  const view = AgentViewSchema.parse(viewRes.body);
  assert.equal(view.state, "active");
  assert.equal(view.proposalsCreated, 0);

  // Run-now is refused without a signed-in member of THAT squadron.
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true })).status, 401);
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true }, outsiderHeaders)).status, 403);
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true }, otherSquadHeaders)).status, 403);
  assert.equal(f.rpcHarness.sent.length, 0);

  // Runs list & detail are also refused without a signed-in member of THAT squadron.
  assert.equal((await f.call(runsPath)).status, 401);
  assert.equal((await f.call(runsPath, "GET", undefined, outsiderHeaders)).status, 403);
  assert.equal((await f.call(`${runsPath}/run-1`, "GET", undefined, outsiderHeaders)).status, 403);

  // Run-now #1 by signed-in member creates proposal #1!
  const patch1 = await f.call(agentPath, "PATCH", { runNow: true }, memberHeaders);
  assert.equal(patch1.status, 200);
  const after1 = AgentViewSchema.parse(patch1.body);
  assert.equal(after1.proposalsCreated, 1);
  assert.ok(after1.lastRunId);
  assert.equal(f.rpcHarness.sent.length, 1);

  // Run-now #2 and #3 are deduped -> still 1 proposal on chain!
  f.clock.time += 10_000;
  const patch2 = await f.call(agentPath, "PATCH", { runNow: true }, memberHeaders);
  assert.equal(patch2.status, 200);
  const after2 = AgentViewSchema.parse(patch2.body);
  assert.equal(after2.proposalsCreated, 1);
  assert.notEqual(after2.lastRunId, after1.lastRunId);

  f.clock.time += 10_000;
  const patch3 = await f.call(agentPath, "PATCH", { runNow: true }, memberHeaders);
  assert.equal(patch3.status, 200);
  const after3 = AgentViewSchema.parse(patch3.body);
  assert.equal(after3.proposalsCreated, 1);
  assert.equal(f.rpcHarness.sent.length, 1);

  // List runs returns newest first with working `limit` and `before` pagination.
  const listAll = await f.call(runsPath, "GET", undefined, memberHeaders);
  assert.equal(listAll.status, 200);
  const runs = AgentRunRecordSchema.array().parse(listAll.body);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((r) => r.runId), [after3.lastRunId, after2.lastRunId, after1.lastRunId]);

  const page2 = await f.call(`${runsPath}?limit=1&before=${after3.lastRunId}`, "GET", undefined, memberHeaders);
  assert.equal(page2.status, 200);
  assert.deepEqual(AgentRunRecordSchema.array().parse(page2.body).map((r) => r.runId), [after2.lastRunId]);

  // Run detail returns the exact stored AgentRunRecord with memo `agent:<runId>`.
  const detail = await f.call(`${runsPath}/${after1.lastRunId}`, "GET", undefined, memberHeaders);
  assert.equal(detail.status, 200);
  const run1 = AgentRunRecordSchema.parse(detail.body);
  assert.equal(run1.status, "proposed");
  assert.equal(run1.proposal?.index, "1");
  assert.equal(run1.options.find((o) => o.id === run1.chosen?.id)?.plan.memo, agentMemo(run1.runId));

  // Validation and 404 checks.
  assert.equal((await f.call(`${runsPath}/missing-run`, "GET", undefined, memberHeaders)).status, 404);
  assert.equal((await f.call(`${runsPath}/bad!id`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(`${runsPath}?limit=0`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(`${runsPath}?limit=101`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(`${runsPath}?before=bad!cursor`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(agentPath, "PATCH", { unknownField: true }, memberHeaders)).status, 400);
  assert.equal((await f.call(agentPath, "PATCH", { paused: true, runNow: true }, memberHeaders)).status, 400);

  // Pause via PATCH -> runNow returns 409 AGENT_PAUSED.
  const paused = await f.call(agentPath, "PATCH", { paused: true, duties: ["watch"] }, memberHeaders);
  assert.equal(paused.status, 200);
  assert.equal(AgentViewSchema.parse(paused.body).state, "paused");
  const runWhilePaused = await f.call(agentPath, "PATCH", { runNow: true }, memberHeaders);
  assert.equal(runWhilePaused.status, 409);
  assert.equal(ApiErrorSchema.parse(runWhilePaused.body).error.code, "AGENT_PAUSED");
});

test("POST /agent creates an Initiate-only key once and returns 409 on repeat", async (t) => {
  const f = await startFixtureServer(t);
  const headers = await f.login(f.otherSquadMember);
  const path = `/v1/squadrons/${f.otherSquadron}/agent`;

  assert.equal((await f.call(path, "POST", { label: "Ops" })).status, 401);
  const created = await f.call(path, "POST", { label: "Ops", duties: ["watch"] }, headers);
  assert.equal(created.status, 201);
  const parsed = AgentCreatedSchema.parse(created.body);
  assert.equal(parsed.agent.label, "Ops");
  assert.deepEqual(parsed.agent.duties, ["watch"]);
  assert.deepEqual(parsed.addMember, {
    op: "addMember",
    newMember: { key: parsed.agent.key, initiate: true, vote: false, execute: false },
  });
  // Duplicate creation is 409.
  assert.equal((await f.call(path, "POST", {}, headers)).status, 409);
});

test("run-now rate limit returns 429 with Retry-After and resets after the window", async (t) => {
  const f = await startFixtureServer(t, { runNowRateMax: 2, writeRateMax: 10 });
  const headers = await f.login(f.member);
  const pol = await signPolicy(f.multisigAddr, f.member);
  assert.equal((await f.call(`/v1/squadrons/${f.multisigAddr}/policy`, "PUT", pol, headers)).status, 200);

  const agentPath = `/v1/squadrons/${f.multisigAddr}/agent`;
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true }, headers)).status, 200);
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true }, headers)).status, 200);
  const limited = await f.call(agentPath, "PATCH", { runNow: true }, headers);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal(ApiErrorSchema.parse(limited.body).error.code, "RATE_LIMITED");

  // After rate-limit window expires, run-now succeeds again.
  f.clock.time += 60_000;
  assert.equal((await f.call(agentPath, "PATCH", { runNow: true }, headers)).status, 200);
});

test("without AGENT_KEY_SECRET, the key service reports 503 while read-only services remain available", async (t) => {
  const f = await startFixtureServer(t, { noKeys: true });
  const headers = await f.login(f.member);
  const status = await f.call(`/v1/squadrons/${f.multisigAddr}/agent`);
  assert.equal(status.status, 503);
  assert.equal(ApiErrorSchema.parse(status.body).error.code, "AGENT_UNAVAILABLE");
  const post = await f.call(`/v1/squadrons/${f.multisigAddr}/agent`, "POST", {}, headers);
  assert.equal(post.status, 503);
  assert.equal(ApiErrorSchema.parse(post.body).error.code, "AGENT_UNAVAILABLE");

  // Also verify folder-discovery createRouter(core, {}) with empty env succeeds cleanly.
  const config = loadConfig({ PORT: "38013", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example" });
  const store = new Store(":memory:");
  t.after(() => store.close());
  const core: CoreServices = { config, store, auth: new Auth(config, store, async () => null) };
  const router = createRouter(core, {});
  assert.equal(typeof router, "function");
});

test("core folder discovery mounts apps/server/src/routes/agent automatically under /v1", async (t) => {
  const config = loadConfig({ PORT: "38014", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example" });
  const runtime = await createApp(config);
  t.after(() => runtime.close());
  assert.ok(runtime.mountedRoutes.includes("agent"), `expected 'agent' in ${JSON.stringify(runtime.mountedRoutes)}`);
});

test("AG-4: a member of another squadron cannot exhaust the write bucket or block pausing an agent", async (t) => {
  const root = tempDir("agt02-ag4-");
  const store = new Store(join(root, "s.sqlite"));
  t.after(() => store.close());

  const X = "11111111111111111111111111111112";
  const Y = "SysvarC1ock11111111111111111111111111111111";
  const AGENT = "SysvarRent111111111111111111111111111111111";

  const core = {
    config: { rateLimitWindowMs: 60_000 },
    store,
    auth: {
      requireMember: () => (rq: express.Request, res: express.Response, next: express.NextFunction) => {
        res.locals.session = { address: rq.get("authorization") };
        next();
      },
    },
  };
  const paused: string[] = [];
  const host = {
    async patchAgent(m: string, patch: { paused?: boolean }) {
      if (patch.paused) paused.push(m);
      return {
        multisig: m,
        key: AGENT,
        label: "Treasury agent",
        state: patch.paused ? "paused" : "active",
        duties: ["watch"],
        mode: "rule",
        provider: "none",
        proposalsCreated: 0,
        rentLamports: "0",
        createdAt: 1,
      };
    },
  };

  const app = express();
  app.use(express.json());
  app.use("/v1", createAgentRouter(core as never, host as never, {
    allowedSquadrons: [X, Y],
    writeRateMax: 3,
    runNowRateMax: 3,
  }));
  app.use(errorHandler);
  const server = createServer(app);
  const socketPath = join(root, "ag4.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  const patch = (m: string, who: string, body: unknown) => new Promise<number>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      { socketPath, method: "PATCH", path: `/v1/squadrons/${m}/agent`, headers: { "content-type": "application/json", authorization: who } },
      (res) => { res.resume(); resolve(res.statusCode!); },
    );
    req.on("error", reject);
    req.end(data);
  });

  // Attacker exhausts squadron X's write bucket (all requests share the same local socket peer).
  for (let i = 0; i < 3; i++) assert.equal(await patch(X, "attacker", { duties: ["watch"] }), 200);
  assert.equal(await patch(X, "attacker", { duties: ["watch"] }), 429);

  // Victim in squadron Y can both pause and update duties without interference from X.
  assert.equal(await patch(Y, "victim", { paused: true }), 200);
  assert.deepEqual(paused, [Y]);
  for (let i = 0; i < 3; i++) assert.equal(await patch(Y, "victim", { duties: ["watch"] }), 200);
  assert.equal(await patch(Y, "victim", { duties: ["watch"] }), 429);

  // Even after exhausting their own write bucket on squadron Y, a pure pause still succeeds.
  assert.equal(await patch(Y, "victim", { paused: true }), 200);
  assert.deepEqual(paused, [Y, Y]);
});

test("AG-2: threshold > 1 reports waitingForSignatures on GET /agent and blocks proposing until second voter signs via POST /policy/signatures", async (t) => {
  const f = await startFixtureServer(t, { threshold: 2 });
  const member1Headers = await f.login(f.member);
  const member2Headers = await f.login(f.member2);
  const botHeaders = await f.login(f.initiateOnlyBot);
  const outsiderHeaders = await f.login(f.outsider);

  const policyPath = `/v1/squadrons/${f.multisigAddr}/policy`;
  const sigsPath = `/v1/squadrons/${f.multisigAddr}/policy/signatures`;
  const agentPath = `/v1/squadrons/${f.multisigAddr}/agent`;
  const runsPath = `/v1/squadrons/${f.multisigAddr}/agent/runs`;

  // Before any policy is stored, GET /agent reports policyApproval.state = noPolicy.
  const beforePolicy = AgentStateViewSchema.parse((await f.call(agentPath)).body);
  assert.deepEqual(beforePolicy.policyApproval, { state: "noPolicy" });

  // Member 1 stores policy v1 (threshold = 2, only 1 signature so far).
  const pol = await signPolicy(f.multisigAddr, f.member, { version: 1 });
  assert.equal((await f.call(policyPath, "PUT", pol, member1Headers)).status, 200);

  // GET /agent reports typed waitingForSignatures state with "waiting for 1 more signature".
  const waitingView = AgentStateViewSchema.parse((await f.call(agentPath)).body);
  assert.equal(waitingView.policyApproval?.state, "waitingForSignatures");
  if (waitingView.policyApproval?.state === "waitingForSignatures") {
    assert.equal(waitingView.policyApproval.threshold, 2);
    assert.equal(waitingView.policyApproval.validSignatures, 1);
    assert.equal(waitingView.policyApproval.remainingSignatures, 1);
    assert.deepEqual(waitingView.policyApproval.signers, [f.member.address]);
    assert.equal(waitingView.policyApproval.message, "waiting for 1 more signature");
  }

  // Triggering runNow produces an advice record explaining why it did not propose and sends 0 proposals.
  const waitingRunRes = await f.call(agentPath, "PATCH", { runNow: true }, member1Headers);
  assert.equal(waitingRunRes.status, 200);
  const waitingAfterRun = AgentStateViewSchema.parse(waitingRunRes.body);
  assert.equal(waitingAfterRun.proposalsCreated, 0);
  assert.equal(f.rpcHarness.sent.length, 0);
  assert.ok(waitingAfterRun.lastRunId);
  const runDetail = AgentRunRecordSchema.parse((await f.call(`${runsPath}/${waitingAfterRun.lastRunId}`, "GET", undefined, member1Headers)).body);
  assert.equal(runDetail.status, "advised");
  assert.equal(runDetail.options.length, 0, "AG-18: runner must not evaluate options against an unpromoted pending policy");
  assert.match(runDetail.error ?? "", /no active policy/i);
  assert.match(runDetail.error ?? "", /waiting for 1 more signature/i);

  // POST /policy/signatures enforces sign-in, membership, matching hash, voting human member, valid sig and non-duplicate.
  const msg = policySigningMessage(f.multisigAddr, pol);
  const validSecondBody = { hash: pol.hash, signedBy: f.member2.address, sig: f.member2.signMessage(msg) };
  assert.equal((await f.call(sigsPath, "POST", validSecondBody)).status, 401);
  assert.equal((await f.call(sigsPath, "POST", validSecondBody, outsiderHeaders)).status, 403);
  assert.equal((await f.call(sigsPath, "POST", { ...validSecondBody, hash: "0".repeat(64) }, member2Headers)).status, 409);
  assert.equal((await f.call(sigsPath, "POST", { hash: pol.hash, signedBy: f.member.address, sig: pol.sig }, member1Headers)).status, 409);

  // Initiate-only member (no Vote) cannot co-sign (403 SIGNER_CANNOT_VOTE).
  const botCoSig = await f.call(
    sigsPath,
    "POST",
    { hash: pol.hash, signedBy: f.initiateOnlyBot.address, sig: f.initiateOnlyBot.signMessage(msg) },
    botHeaders,
  );
  assert.equal(botCoSig.status, 403);
  assert.equal(ApiErrorSchema.parse(botCoSig.body).error.code, "SIGNER_CANNOT_VOTE");

  // Bad signature for member2 is refused (403 BAD_SIGNATURE).
  const badCoSig = await f.call(
    sigsPath,
    "POST",
    { hash: pol.hash, signedBy: f.member2.address, sig: encodeBase58(Buffer.alloc(64, 2)) },
    member2Headers,
  );
  assert.equal(badCoSig.status, 403);
  assert.equal(ApiErrorSchema.parse(badCoSig.body).error.code, "BAD_SIGNATURE");

  // Agent key signature is refused (403 SIGNER_IS_AGENT).
  const agentCoSig = await f.call(
    sigsPath,
    "POST",
    { hash: pol.hash, signedBy: f.preIssued!.key.address, sig: encodeBase58(Buffer.alloc(64, 3)) },
    member1Headers,
  );
  assert.equal(agentCoSig.status, 403);
  assert.equal(ApiErrorSchema.parse(agentCoSig.body).error.code, "SIGNER_IS_AGENT");

  // Valid second voting member signature -> 201 and threshold met!
  const accepted = await f.call(sigsPath, "POST", validSecondBody, member2Headers);
  assert.equal(accepted.status, 201);
  const approval = PolicyApprovalResponseSchema.parse(accepted.body);
  assert.equal(approval.state, "approved");
  assert.equal(approval.validSignatures, 2);
  assert.equal(approval.remainingSignatures, 0);
  assert.deepEqual(approval.signers, [f.member.address, f.member2.address]);

  // Submitting the same member2 signature again is refused with 409 SIGNATURE_ALREADY_STORED.
  assert.equal((await f.call(sigsPath, "POST", validSecondBody, member2Headers)).status, 409);

  // GET /agent now reports approved, and runNow creates proposal #1!
  const approvedView = AgentStateViewSchema.parse((await f.call(agentPath)).body);
  assert.equal(approvedView.policyApproval?.state, "approved");

  f.clock.time += 10_000;
  const proposedRes = await f.call(agentPath, "PATCH", { runNow: true }, member2Headers);
  assert.equal(proposedRes.status, 200);
  assert.equal(AgentStateViewSchema.parse(proposedRes.body).proposalsCreated, 1);
  assert.equal(f.rpcHarness.sent.length, 1);
});

test("AG-10: PUT /policy enforces per-member daily write limit with 429 and Retry-After without blocking other members", async (t) => {
  const f = await startFixtureServer(t, { threshold: 1, includeExtraMembers: true, maxPolicyWritesPerMemberPerDay: 3, writeRateMax: 50 });
  const member1Headers = await f.login(f.member);
  const member2Headers = await f.login(f.member2);
  const policyPath = `/v1/squadrons/${f.multisigAddr}/policy`;

  for (let v = 1; v <= 3; v++) {
    const p = await signPolicy(f.multisigAddr, f.member, { version: v });
    assert.equal((await f.call(policyPath, "PUT", p, member1Headers)).status, 200);
  }

  // 4th policy write by member 1 on the same UTC day returns 429 POLICY_DAILY_WRITE_LIMIT with Retry-After.
  const v4ByMember1 = await signPolicy(f.multisigAddr, f.member, { version: 4 });
  const limited = await f.call(policyPath, "PUT", v4ByMember1, member1Headers);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal(ApiErrorSchema.parse(limited.body).error.code, "POLICY_DAILY_WRITE_LIMIT");

  // Member 2 can still store a stopping policy (version 4) on the same UTC day!
  const stopByMember2 = await signPolicy(f.multisigAddr, f.member2, {
    version: 4,
    agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
  });
  const stored = await f.call(policyPath, "PUT", stopByMember2, member2Headers);
  assert.equal(stored.status, 200);
  assert.equal(PolicySchema.parse(stored.body).agent.mayPropose, false);
});

test("AG-16: HTTP routes separate active and pending policies and report both on GET /agent and GET /policy/pending", async (t) => {
  const f = await startFixtureServer(t, { threshold: 2, pendingPolicyTtlMs: 3_600_000 });
  const m1Headers = await f.login(f.member);
  const m2Headers = await f.login(f.member2);
  const policyPath = `/v1/squadrons/${f.multisigAddr}/policy`;
  const pendingPath = `/v1/squadrons/${f.multisigAddr}/policy/pending`;
  const sigsPath = `/v1/squadrons/${f.multisigAddr}/policy/signatures`;
  const agentPath = `/v1/squadrons/${f.multisigAddr}/agent`;

  // Approve v1 with both members.
  const v1 = await signPolicy(f.multisigAddr, f.member, { version: 1, minRunwayMonths: 6 });
  assert.equal((await f.call(policyPath, "PUT", v1, m1Headers)).status, 200);
  const pendingV1 = await f.call(pendingPath);
  assert.equal(pendingV1.status, 200);
  assert.equal(PendingPolicyStateResponseSchema.parse(pendingV1.body).approval.state, "waitingForSignatures");
  assert.equal(
    (await f.call(sigsPath, "POST", { hash: v1.hash, signedBy: f.member2.address, sig: f.member2.signMessage(policySigningMessage(f.multisigAddr, v1)) }, m2Headers)).status,
    201,
  );
  assert.equal((await f.call(pendingPath)).status, 404);

  // Member 2 submits pending v2 (1 signature): GET /policy STILL serves active v1; GET /policy/pending serves v2.
  const v2 = await signPolicy(f.multisigAddr, f.member2, { version: 2, minRunwayMonths: 120 });
  assert.equal((await f.call(policyPath, "PUT", v2, m2Headers)).status, 200);
  assert.equal(PolicySchema.parse((await f.call(policyPath)).body).hash, v1.hash);
  const pendingV2 = PendingPolicyStateResponseSchema.parse((await f.call(pendingPath)).body);
  assert.equal(pendingV2.policy.hash, v2.hash);
  assert.equal(pendingV2.approval.state, "waitingForSignatures");
  if (pendingV2.approval.state === "waitingForSignatures") {
    assert.equal(pendingV2.approval.remainingSignatures, 1);
  }

  // GET /agent reports BOTH active v1 and pending v2.
  const view = AgentStateViewSchema.parse((await f.call(agentPath)).body);
  assert.equal(view.policyApproval?.state, "approved");
  assert.equal(view.pendingPolicyApproval?.version, 2);
  assert.equal(view.pendingPolicyApproval?.remainingSignatures, 1);
  assert.equal(view.policySummary?.activeVersion, 1);
  assert.equal(view.policySummary?.pendingVersion, 2);
  assert.equal(view.policySummary?.pendingRemainingSignatures, 1);

  // Member 1 alone cannot abort Member 2's pending v2 with 1 signature (409 PENDING_POLICY_LOCKED).
  const v2Compete = await signPolicy(f.multisigAddr, f.member, { version: 2, minRunwayMonths: 9 });
  const locked = await f.call(policyPath, "PUT", v2Compete, m1Headers);
  assert.equal(locked.status, 409);
  assert.equal(ApiErrorSchema.parse(locked.body).error.code, "PENDING_POLICY_LOCKED");

  // Co-signing v2 promotes it to Active v2 and clears GET /policy/pending.
  const promoted = await f.call(
    sigsPath,
    "POST",
    { hash: v2.hash, signedBy: f.member.address, sig: f.member.signMessage(policySigningMessage(f.multisigAddr, v2)) },
    m1Headers,
  );
  assert.equal(promoted.status, 201);
  assert.equal(PolicyApprovalResponseSchema.parse(promoted.body).state, "approved");
  assert.equal(PolicySchema.parse((await f.call(policyPath)).body).hash, v2.hash);
  assert.equal((await f.call(pendingPath)).status, 404);
});

test("AG-17: single signed-in session and 1-of-N attacker multisig are bounded per session and per squadron per day and cannot stuff agent_policy_signatures", async (t) => {
  const svm = makeSvm();
  const wallets = Array.from({ length: 5 }, () => makeWallet());
  const outsider = makeWallet();
  const squad = setupMultisig(svm, {
    member: wallets[0]!.keypair,
    threshold: 1,
    timeLock: 0,
    members: wallets.map((w) => ({ key: w.keypair.publicKey, permissions: multisig.types.Permissions.all() })),
  });
  const msAddr = squad.multisigPda.toBase58();
  // Two additional attacker-owned 1-of-1 multisigs to test cross-squadron session cap.
  const squadB = setupMultisig(svm, {
    member: wallets[0]!.keypair,
    threshold: 1,
    timeLock: 0,
    members: [{ key: wallets[0]!.keypair.publicKey, permissions: multisig.types.Permissions.all() }],
  });
  const squadC = setupMultisig(svm, {
    member: wallets[0]!.keypair,
    threshold: 1,
    timeLock: 0,
    members: [{ key: wallets[0]!.keypair.publicKey, permissions: multisig.types.Permissions.all() }],
  });
  const msB = squadB.multisigPda.toBase58();
  const msC = squadC.multisigPda.toBase58();
  const rpcHarness = makeLocalRpc(svm);

  const config = loadConfig({ PORT: "38117", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: ":memory:", SIWS_ORIGIN: "https://treasury.example" });
  const store = new Store(":memory:");
  t.after(() => store.close());
  const walletAddrs = new Set(wallets.map((w) => w.address));
  const auth = new Auth(
    config,
    store,
    async (m, k) => {
      if (m === msAddr && walletAddrs.has(k)) return { key: k, initiate: true, vote: true, execute: true };
      if ((m === msB || m === msC) && k === wallets[0]!.address) return { key: k, initiate: true, vote: true, execute: true };
      return null;
    },
    () => NOW,
  );
  const core: CoreServices = { config, store, auth };
  // keys = null (no agent exists), daily per-member limit = 2 (per-session = 4, per-squadron = 6).
  const host = createAgentHost(core, {
    allowedSquadrons: [msAddr, msB, msC],
    rpc: rpcHarness.rpc,
    keys: null,
    maxPolicyWritesPerMemberPerDay: 2,
    now: () => NOW,
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", createAgentRouter(core, host, { now: () => NOW, writeRateMax: 1000 }));
  app.use(notFound);
  app.use(errorHandler);
  const server = createServer(app);
  const root = tempDir("agt02-ag17-");
  const socketPath = join(root, "ag17.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await host.close();
  });

  const call = (path: string, method: string, body: unknown, headers: Record<string, string>) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const bytes = JSON.stringify(body);
      const req = request(
        { socketPath, path, method, headers: { "content-type": "application/json", ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      req.end(bytes);
    });

  const headersFor = (addr: Address) => {
    const sess = store.issueSession(addr, randomBytes(12).toString("hex"), NOW + 300_000, NOW + 86_400_000)!;
    return { authorization: `Bearer ${sess.token}` };
  };

  // 1. Non-member session cannot write policies or signatures.
  const outsiderHeaders = headersFor(outsider.address);
  const pOut = await signPolicy(msAddr, outsider, { version: 1 });
  assert.equal((await call(`/v1/squadrons/${msAddr}/policy`, "PUT", pOut, outsiderHeaders)).status, 403);

  // 2. Exact AG-17 proof loop: single signed-in session (wallets[0]) tries all 5 member keys + co-signatures.
  const w0Headers = headersFor(wallets[0]!.address);
  let version = 1;
  let storedPolicies = 0;
  let storedSigs = 0;
  for (const primary of wallets) {
    for (let round = 0; round < 2; round++) {
      const pol = await signPolicy(msAddr, primary, {
        version,
        agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
      });
      const putRes = await call(`/v1/squadrons/${msAddr}/policy`, "PUT", pol, w0Headers);
      if (putRes.status === 200) {
        storedPolicies++;
        version++;
      } else if (primary.address !== wallets[0]!.address) {
        assert.equal(putRes.status, 403);
        assert.equal(ApiErrorSchema.parse(putRes.body).error.code, "SIGNER_SESSION_MISMATCH");
      }
      for (const co of wallets) {
        if (co.address === primary.address) continue;
        const postRes = await call(
          `/v1/squadrons/${msAddr}/policy/signatures`,
          "POST",
          { hash: pol.hash, signedBy: co.address, sig: co.signMessage(policySigningMessage(msAddr, pol)) },
          w0Headers,
        );
        if (postRes.status === 201) storedSigs++;
      }
    }
  }
  assert.ok(storedPolicies <= 2, `one session stored ${storedPolicies} policies despite daily limit 2`);
  assert.equal(storedSigs, 0, `threshold-1 agentless squadron accepted ${storedSigs} append-only signature rows`);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM agent_policy_signatures").get()?.n, 0);

  // 3. Cross-squadron per-session cap (4/day for wallets[0] across msAddr + msB + msC).
  assert.equal((await call(`/v1/squadrons/${msB}/policy`, "PUT", await signPolicy(msB, wallets[0]!, { version: 1 }), w0Headers)).status, 200);
  assert.equal((await call(`/v1/squadrons/${msB}/policy`, "PUT", await signPolicy(msB, wallets[0]!, { version: 2 }), w0Headers)).status, 200);
  const crossSquadBlocked = await call(`/v1/squadrons/${msC}/policy`, "PUT", await signPolicy(msC, wallets[0]!, { version: 1 }), w0Headers);
  assert.equal(crossSquadBlocked.status, 429);
  assert.equal(ApiErrorSchema.parse(crossSquadBlocked.body).error.code, "POLICY_DAILY_WRITE_LIMIT");

  // 4. Per-squadron daily cap (6/day across ALL distinct wallet sessions on msAddr).
  let squadTotal = storedPolicies;
  for (let i = 1; i < wallets.length; i++) {
    const wi = wallets[i]!;
    const wiHeaders = headersFor(wi.address);
    for (let round = 0; round < 2; round++) {
      const pol = await signPolicy(msAddr, wi, { version });
      const res = await call(`/v1/squadrons/${msAddr}/policy`, "PUT", pol, wiHeaders);
      if (res.status === 200) {
        squadTotal++;
        version++;
      } else {
        assert.equal(res.status, 429);
        assert.equal(ApiErrorSchema.parse(res.body).error.code, "POLICY_DAILY_WRITE_LIMIT");
      }
    }
  }
  assert.equal(squadTotal, 6, "per-squadron daily cap must bound total writes across all N members of an attacker 1-of-N multisig");

  // 5. On a threshold-3 multisig, superseded/expired pending policies & pending signatures are pruned and signature writes are daily-capped.
  const t3Wallets = Array.from({ length: 4 }, () => makeWallet());
  const squadT3 = setupMultisig(svm, {
    member: t3Wallets[0]!.keypair,
    threshold: 3,
    timeLock: 0,
    members: t3Wallets.map((w) => ({ key: w.keypair.publicKey, permissions: multisig.types.Permissions.all() })),
  });
  const msT3 = squadT3.multisigPda.toBase58();
  let t3Now = NOW;
  const storeT3 = new Store(":memory:");
  t.after(() => storeT3.close());
  const t3AddrSet = new Set(t3Wallets.map((w) => w.address));
  const authT3 = new Auth(
    config,
    storeT3,
    async (m, k) => (m === msT3 && t3AddrSet.has(k) ? { key: k, initiate: true, vote: true, execute: true } : null),
    () => t3Now,
  );
  const coreT3: CoreServices = { config, store: storeT3, auth: authT3 };
  const hostT3 = createAgentHost(coreT3, {
    allowedSquadrons: [msT3],
    rpc: rpcHarness.rpc,
    keys: null,
    maxPolicyWritesPerMemberPerDay: 5,
    maxPolicySignatureWritesPerMemberPerDay: 1,
    pendingPolicyTtlMs: 60_000,
    now: () => t3Now,
  });
  t.after(() => hostT3.close());

  const p1 = await signPolicy(msT3, t3Wallets[0]!, { version: 1, minRunwayMonths: 6 });
  await hostT3.putPolicy(msT3, p1, { principal: t3Wallets[0]!.address });
  // Wallet 1 co-signs p1 (2 of 3 -> still pending).
  const s1 = await hostT3.addPolicySignature(
    msT3,
    { hash: p1.hash, signedBy: t3Wallets[1]!.address, sig: t3Wallets[1]!.signMessage(policySigningMessage(msT3, p1)) },
    { principal: t3Wallets[1]!.address },
  );
  assert.equal(s1.state, "waitingForSignatures");
  assert.equal(storeT3.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policy_signatures WHERE multisig = ?").get(msT3)?.n, 1);

  // Expire p1 and replace with p1b: superseded pending row and its pending signature MUST be pruned!
  t3Now += 60_000;
  const p1b = await signPolicy(msT3, t3Wallets[0]!, { version: 1, minRunwayMonths: 9 });
  await hostT3.putPolicy(msT3, p1b, { principal: t3Wallets[0]!.address });
  assert.equal(storeT3.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policies WHERE multisig = ?").get(msT3)?.n, 1);
  assert.equal(storeT3.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policy_signatures WHERE multisig = ?").get(msT3)?.n, 0);

  // Wallet 1 already used its 1/day signature write quota -> 2nd signature write on same UTC day is refused with 429 POLICY_SIGNATURE_DAILY_LIMIT!
  await assert.rejects(
    hostT3.addPolicySignature(
      msT3,
      { hash: p1b.hash, signedBy: t3Wallets[1]!.address, sig: t3Wallets[1]!.signMessage(policySigningMessage(msT3, p1b)) },
      { principal: t3Wallets[1]!.address },
    ),
    (e: unknown) => e instanceof HttpError && e.status === 429 && e.code === "POLICY_SIGNATURE_DAILY_LIMIT",
  );
});

test("briefing read routes enforce member sessions, pagination and validation and serve FileBriefingStore records", async (t) => {
  const f = await startFixtureServer(t);
  const memberHeaders = await f.login(f.member);
  const outsiderHeaders = await f.login(f.outsider);
  const otherSquadHeaders = await f.login(f.otherSquadMember);

  const briefingsPath = `/v1/squadrons/${f.multisigAddr}/agent/briefings`;
  const latestPath = `${briefingsPath}/latest`;

  // Unauthenticated and non-member requests are refused identically to run reads.
  assert.equal((await f.call(latestPath)).status, 401);
  assert.equal((await f.call(briefingsPath)).status, 401);
  assert.equal((await f.call(latestPath, "GET", undefined, outsiderHeaders)).status, 403);
  assert.equal((await f.call(briefingsPath, "GET", undefined, otherSquadHeaders)).status, 403);

  // Empty state: latest -> 404 BRIEFING_NOT_FOUND, list -> [].
  const emptyLatest = await f.call(latestPath, "GET", undefined, memberHeaders);
  assert.equal(emptyLatest.status, 404);
  assert.equal(ApiErrorSchema.parse(emptyLatest.body).error.code, "BRIEFING_NOT_FOUND");
  const emptyList = await f.call(briefingsPath, "GET", undefined, memberHeaders);
  assert.equal(emptyList.status, 200);
  assert.deepEqual(emptyList.body, []);

  // Store two briefings at distinct timestamps via the single host (FileBriefingStore on disk).
  const b1 = await f.host.runBriefing(f.multisigAddr);
  assert.ok(b1.briefing !== null);
  assert.equal(b1.briefing.summary?.writer, "template");
  f.clock.time += 60_000;
  const b2 = await f.host.runBriefing(f.multisigAddr);
  assert.ok(b2.briefing !== null);
  assert.equal(b2.briefing.previousAt, b1.briefing.at);

  // Latest returns newest briefing.
  const latestRes = await f.call(latestPath, "GET", undefined, memberHeaders);
  assert.equal(latestRes.status, 200);
  assert.equal(BriefingSchema.parse(latestRes.body).id, b2.briefing.id);

  // List returns newest first and paginates with limit & before.
  const listRes = await f.call(briefingsPath, "GET", undefined, memberHeaders);
  assert.equal(listRes.status, 200);
  const listed = BriefingSchema.array().parse(listRes.body);
  assert.deepEqual(listed.map((b) => b.id), [b2.briefing.id, b1.briefing.id]);

  const page2 = await f.call(`${briefingsPath}?limit=1&before=${b2.briefing.id}`, "GET", undefined, memberHeaders);
  assert.equal(page2.status, 200);
  assert.deepEqual(BriefingSchema.array().parse(page2.body).map((b) => b.id), [b1.briefing.id]);

  // Detail by id + validation errors.
  const byId = await f.call(`${briefingsPath}/${b1.briefing.id}`, "GET", undefined, memberHeaders);
  assert.equal(byId.status, 200);
  assert.equal(BriefingSchema.parse(byId.body).id, b1.briefing.id);
  assert.equal((await f.call(`${briefingsPath}/missing-id`, "GET", undefined, memberHeaders)).status, 404);
  assert.equal((await f.call(`${briefingsPath}/bad!id`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(`${briefingsPath}?limit=0`, "GET", undefined, memberHeaders)).status, 400);
  assert.equal((await f.call(`${briefingsPath}?before=bad!cursor`, "GET", undefined, memberHeaders)).status, 400);
});

test("AG-24: pause returns 200 while 4 hung runs saturate all slots and exhaust the agent RPC budget, and falls back to fresh verified membership on upstream 503", async (t) => {
  const root = tempDir("agt02-ag24-pause-");
  const svm = makeSvm();
  const member = makeWallet();
  const outsider = makeWallet();
  const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));
  const keys = new AgentKeyService({ dir: join(root, "keys"), secret });

  const makeSquad = () => {
    const createKey = Keypair.generate();
    const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const addr = msPda.toBase58();
    const issued = keys.create(addr);
    const squad = setupMultisig(svm, {
      member: member.keypair,
      createKey,
      threshold: 1,
      timeLock: 0,
      members: [
        { key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    return { addr, squad, agentKey: issued.key.address, vault: squad.vaultPda.toBase58() };
  };

  const [sq1, sq2, sq3, sq4, sqTarget, sqTarget2] = [
    makeSquad(), makeSquad(), makeSquad(), makeSquad(), makeSquad(), makeSquad(),
  ];
  const allSquads = [sq1, sq2, sq3, sq4, sqTarget, sqTarget2];
  const hungSet = new Set<Address>([sq1.addr, sq2.addr, sq3.addr, sq4.addr]);
  const agentByMs = new Map(allSquads.map((s) => [s.addr, s.agentKey]));
  const rpcHarness = makeLocalRpc(svm);

  let trackAgentRpcCalls = false;
  let agentRpcCallsDuringPause = 0;
  const wrappedAgentRpc = new Proxy(rpcHarness.rpc, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (trackAgentRpcCalls) agentRpcCallsDuringPause++;
        return value.apply(target, args);
      };
    },
  });

  const clock = { time: NOW };
  const config = loadConfig({
    PORT: "38124",
    RPC_URL: "http://127.0.0.1:9/",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://treasury.example",
  });
  const store = new Store(":memory:");
  t.after(() => store.close());

  let upstreamMode: "ok" | "unavailable" | "removed" = "ok";
  let pauseReadMemberCalls = 0;
  const auth = new Auth(
    config,
    store,
    async (ms, addr) => {
      pauseReadMemberCalls++;
      if (upstreamMode === "unavailable") {
        throw new Error("RPC quota exhausted");
      }
      if (upstreamMode === "removed") return null;
      if (addr === member.address && allSquads.some((s) => s.addr === ms)) {
        return { key: addr, initiate: true, vote: true, execute: true };
      }
      return null;
    },
    () => clock.time,
  );
  const core: CoreServices = { config, store, auth };

  const releaseHung = Promise.withResolvers<void>();
  let hungEntered = 0;
  const allFourHung = Promise.withResolvers<void>();

  // Each listed squadron gets a 10-call window share; we saturate all 4 run slots with hung runs AND spend sqTarget's entire share.
  const host = createAgentHost(core, {
    allowedSquadrons: allSquads.map((s) => s.addr),
    rpc: wrappedAgentRpc,
    keys,
    maxConcurrentRuns: 4,
    runDeadlineMs: 10_000,
    hostRpcCallBudgetPerWindow: 16,
    minSquadronRpcSharePerWindow: 10,
    runRpcCallBudget: 10,
    minRunIntervalMs: 0,
    minAuditIntervalMs: 0,
    now: () => clock.time,
    coingecko: makeCoinGecko(() => clock.time),
    swap: swapPlanner,
    source: {
      snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agentByMs.get(m)!] }),
      balances: async (snap) => {
        if (hungSet.has(snap.multisig)) {
          hungEntered++;
          if (hungEntered === 4) allFourHung.resolve();
          await releaseHung.promise;
        }
        return [
          { holder: "vault", vaultIndex: 0, owner: snap.vaults[0]!.address, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "100000000000" },
        ];
      },
      positions: async () => [],
    },
  });

  // Store an active policy on all 4 hung squadrons so their runs execute.
  for (const s of [sq1, sq2, sq3, sq4]) {
    const pol = await signPolicy(s.addr, member, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } });
    await host.putPolicy(s.addr, pol, { principal: member.address });
  }

  const app = express();
  app.use(express.json());
  app.use("/v1", createAgentRouter(core, host, {
    now: () => clock.time,
    pauseReservedRpcBudget: 60,
    pauseMembershipFreshnessMs: DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS,
  }));
  app.use(notFound);
  app.use(errorHandler);
  const server = createServer(app);
  const socketPath = join(root, "ag24-pause.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    releaseHung.resolve();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await host.close();
  });

  const call = (path: string, method: string, body: unknown, headers: Record<string, string>) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath,
          path,
          method,
          headers: { ...(bytes !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      if (bytes !== undefined) req.end(bytes);
      else req.end();
    });

  const memberSess = store.issueSession(member.address, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!;
  const outsiderSess = store.issueSession(outsider.address, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!;
  const memberHeaders = { authorization: `Bearer ${memberSess.token}` };
  const outsiderHeaders = { authorization: `Bearer ${outsiderSess.token}` };

  // Pre-verify member's session on sqTarget2 (e.g. normal GET /runs) before the storm hits.
  const preVerify = await call(`/v1/squadrons/${sqTarget2.addr}/agent/runs`, "GET", undefined, memberHeaders);
  assert.equal(preVerify.status, 200);

  // Saturate ALL 4 global run slots with 4 hung runs AND exhaust sqTarget's entire per-squadron RPC share (10/10)!
  const hungPromises = [sq1, sq2, sq3, sq4].map((s) => host.runNow(s.addr));
  await allFourHung.promise;
  while (host.squadronBudgetStatus(sqTarget.addr).remaining > 0) {
    await host.auditSquadron(sqTarget.addr).catch(() => undefined);
  }
  assert.equal(host.budgetStatus().activeRuns, 4, "all 4 global agent run slots must be saturated by hung runs");
  assert.equal(host.squadronBudgetStatus(sqTarget.addr).remaining, 0, "sqTarget's agent RPC share must be completely exhausted");

  // 1. Fresh pause on sqTarget while all 4 run slots are hung and agent RPC budget is 0:
  //    pause uses its own reserved membership budget, makes 0 agent RPC calls, and returns 200 immediately!
  trackAgentRpcCalls = true;
  const pauseCallsBefore = pauseReadMemberCalls;
  const pauseStart = Date.now();
  const pauseRes = await call(`/v1/squadrons/${sqTarget.addr}/agent`, "PATCH", { paused: true }, memberHeaders);
  const pauseElapsed = Date.now() - pauseStart;
  trackAgentRpcCalls = false;

  assert.equal(pauseRes.status, 200, "pause must succeed while all 4 run slots are hung and agent budget is exhausted");
  assert.equal(AgentStateViewSchema.parse(pauseRes.body).state, "paused");
  assert.ok(pauseElapsed < 1_000, `pause must answer immediately without waiting on hung runs, took ${pauseElapsed} ms`);
  assert.equal(agentRpcCallsDuringPause, 0, "pure pause must make 0 calls on the agent host RPC client");
  assert.equal(pauseReadMemberCalls, pauseCallsBefore + 1, "pause membership check uses its own reserved budget");

  // 2. Even if upstream membership RPC itself returns 503 during saturation, a session whose membership
  //    was already verified within the freshness window (sqTarget2) STILL pauses with 200!
  upstreamMode = "unavailable";
  const fallbackPause = await call(`/v1/squadrons/${sqTarget2.addr}/agent`, "PATCH", { paused: true }, memberHeaders);
  assert.equal(fallbackPause.status, 200, "pause must fall back to fresh verified membership when upstream RPC returns 503");
  assert.equal(AgentStateViewSchema.parse(fallbackPause.body).state, "paused");

  // Outsider (never verified) MUST still fail closed with 503 while upstream is unavailable!
  const outsiderPause = await call(`/v1/squadrons/${sqTarget2.addr}/agent`, "PATCH", { paused: true }, outsiderHeaders);
  assert.equal(outsiderPause.status, 503);
  assert.equal(ApiErrorSchema.parse(outsiderPause.body).error.code, "MEMBERSHIP_UNAVAILABLE");

  // Advancing past the 5-minute freshness window expires the fallback (fail closed with 503).
  clock.time += DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS + 1;
  const expiredFallback = await call(`/v1/squadrons/${sqTarget2.addr}/agent`, "PATCH", { paused: true }, memberHeaders);
  assert.equal(expiredFallback.status, 503);

  // Re-verify fresh membership, then simulate member removal (live RPC answers 403 -> immediately evicts cache!).
  upstreamMode = "ok";
  assert.equal((await call(`/v1/squadrons/${sqTarget2.addr}/agent/runs`, "GET", undefined, memberHeaders)).status, 200);
  upstreamMode = "removed";
  const removedPause = await call(`/v1/squadrons/${sqTarget2.addr}/agent`, "PATCH", { paused: true }, memberHeaders);
  assert.equal(removedPause.status, 403);
  assert.equal(ApiErrorSchema.parse(removedPause.body).error.code, "NOT_A_MEMBER");
  // Now if upstream becomes unavailable right after 403 eviction, the evicted member stays refused (503, not 200)!
  upstreamMode = "unavailable";
  const afterEviction = await call(`/v1/squadrons/${sqTarget2.addr}/agent`, "PATCH", { paused: true }, memberHeaders);
  assert.equal(afterEviction.status, 503);

  // Release the 4 hung runs for clean shutdown.
  releaseHung.resolve();
  await Promise.allSettled(hungPromises);
});

test("FIX-QA03C7 point 2: every agent route checks AGENT_SQUADRONS first, returns 404 AGENT_NOT_OFFERED without revealing existence, and 10,000 unlisted requests from many sessions leave listed pools, reserves and counters untouched with zero outbound calls", { timeout: 30_000 }, async (t) => {
  const root = tempDir("agt02-unlisted-10k-");
  const clock = { time: NOW };
  const listedMs = Keypair.generate().publicKey.toBase58();
  const unlistedExisting = Keypair.generate().publicKey.toBase58();
  const unlistedMissing = Keypair.generate().publicKey.toBase58();
  const listedMember = makeWallet();

  const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 31)) });
  keys.create(listedMs);
  // Even if an unlisted squadron has a sealed key on disk, responses must be identical to a nonexistent address.
  keys.create(unlistedExisting);

  const config = loadConfig({
    PORT: "38126",
    RPC_URL: "http://127.0.0.1:9/",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://treasury.example",
    RATE_LIMIT_WINDOW_MS: "60000",
    AGENT_SQUADRONS: listedMs,
  });
  const store = new Store(":memory:");
  t.after(() => store.close());

  let readMemberCalls = 0;
  const auth = new Auth(
    config,
    store,
    async (ms, addr) => {
      readMemberCalls++;
      if ((ms === listedMs || ms === unlistedExisting) && addr === listedMember.address) {
        return { key: addr, initiate: true, vote: true, execute: true };
      }
      return null;
    },
    () => clock.time,
  );
  const core: CoreServices = { config, store, auth };

  let rpcCalls = 0;
  const trackingRpc = new Proxy({}, {
    get: (_target, prop) => (..._args: unknown[]) => {
      rpcCalls++;
      throw new Error(`Unexpected RPC call ${String(prop)}`);
    },
  }) as unknown as RpcClient;

  const host = createAgentHost(core, {
    allowedSquadrons: [listedMs],
    rpc: trackingRpc,
    keys,
    now: () => clock.time,
  });
  t.after(() => host.close());

  const app = express();
  app.use(express.json({ limit: "16kb", strict: true }));
  app.use("/v1", createAgentRouter(core, host, { now: () => clock.time }));
  app.use(notFound);
  app.use(errorHandler);
  const server = createServer(app);
  const socketPath = join(root, "unlisted-10k.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));

  const call = (path: string, method: string, body?: unknown, token?: string) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath,
          path,
          method,
          headers: {
            ...(bytes !== undefined ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      req.end(bytes);
    });

  const expectedError = { error: { code: AGENT_NOT_OFFERED_CODE, message: AGENT_NOT_OFFERED_MESSAGE } };
  const memberToken = store.issueSession(listedMember.address, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!.token;

  // 1. Every single agent route answers identically (404 AGENT_NOT_OFFERED) for both an existing-on-disk unlisted
  //    squadron and a random nonexistent address, with or without auth, revealing nothing.
  for (const target of [unlistedExisting, unlistedMissing]) {
    const routes: Array<[string, string, unknown?]> = [
      ["GET", `/v1/squadrons/${target}/policy`],
      ["GET", `/v1/squadrons/${target}/policy/pending`],
      ["PUT", `/v1/squadrons/${target}/policy`, {}],
      ["POST", `/v1/squadrons/${target}/policy/signatures`, {}],
      ["GET", `/v1/squadrons/${target}/agent`],
      ["POST", `/v1/squadrons/${target}/agent`, {}],
      ["PATCH", `/v1/squadrons/${target}/agent`, { paused: true }],
      ["PATCH", `/v1/squadrons/${target}/agent`, { paused: false }],
      ["PATCH", `/v1/squadrons/${target}/agent`, { runNow: true }],
      ["PATCH", `/v1/squadrons/${target}/agent`, { duties: ["watch"] }],
      ["GET", `/v1/squadrons/${target}/agent/runs`],
      ["GET", `/v1/squadrons/${target}/agent/runs/run-20261204T120000Z-abcd1234`],
      ["GET", `/v1/squadrons/${target}/agent/briefings`],
      ["GET", `/v1/squadrons/${target}/agent/briefings/latest`],
      ["GET", `/v1/squadrons/${target}/agent/briefings/brief-20261204`],
    ];
    for (const [method, path, body] of routes) {
      const res = await call(path, method, body, memberToken);
      assert.equal(res.status, AGENT_NOT_OFFERED_STATUS, `${method} ${path} must answer 404`);
      assert.deepEqual(res.body, expectedError, `${method} ${path} must return identical AGENT_NOT_OFFERED body`);
    }
  }

  // 2. 10,000 requests for unlisted squadrons from 100 distinct sessions across pause/unpause/runNow/create/policy/briefings:
  //    every request answers 404 AGENT_NOT_OFFERED, 0 SQLite rate_limits rows are written, 0 outbound calls happen,
  //    and every pool, reserve, and counter of the listed squadron stays 100% untouched.
  const attackerTokens = Array.from({ length: 100 }, () => {
    const w = Keypair.generate().publicKey.toBase58();
    return store.issueSession(w, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!.token;
  });
  const unlistedTargets = Array.from({ length: 25 }, () => Keypair.generate().publicKey.toBase58());
  const actions: Array<[string, (ms: string) => string, unknown?]> = [
    ["PATCH", (ms) => `/v1/squadrons/${ms}/agent`, { paused: true }],
    ["PATCH", (ms) => `/v1/squadrons/${ms}/agent`, { paused: false }],
    ["PATCH", (ms) => `/v1/squadrons/${ms}/agent`, { runNow: true }],
    ["POST", (ms) => `/v1/squadrons/${ms}/agent`, {}],
    ["PUT", (ms) => `/v1/squadrons/${ms}/policy`, {}],
    ["POST", (ms) => `/v1/squadrons/${ms}/policy/signatures`, {}],
    ["GET", (ms) => `/v1/squadrons/${ms}/policy/pending`],
    ["GET", (ms) => `/v1/squadrons/${ms}/agent/briefings`],
    ["GET", (ms) => `/v1/squadrons/${ms}/agent/briefings/latest`],
    ["GET", (ms) => `/v1/squadrons/${ms}/agent/runs`],
  ];

  const batchSize = 50;
  let totalSent = 0;
  for (let start = 0; start < 10_000; start += batchSize) {
    const batch: Promise<{ status: number; body: unknown }>[] = [];
    for (let i = start; i < start + batchSize; i++) {
      const token = attackerTokens[i % attackerTokens.length]!;
      const target = unlistedTargets[i % unlistedTargets.length]!;
      const [method, pathFn, body] = actions[i % actions.length]!;
      batch.push(call(pathFn(target), method, body, token));
    }
    const results = await Promise.all(batch);
    for (const r of results) {
      assert.equal(r.status, AGENT_NOT_OFFERED_STATUS);
      assert.equal(ApiErrorSchema.parse(r.body).error.code, AGENT_NOT_OFFERED_CODE);
      totalSent++;
    }
  }
  assert.equal(totalSent, 10_000);

  // Zero outbound calls, zero SQLite rate_limits writes, zero listed-squadron budget spend.
  assert.equal(readMemberCalls, 0, "10,000 unlisted requests must make 0 membership RPC calls");
  assert.equal(rpcCalls, 0, "10,000 unlisted requests must make 0 agent RPC calls");
  const rateLimitRows = Number(store.db.prepare("SELECT COUNT(*) AS n FROM rate_limits").get()?.n ?? 0);
  assert.equal(rateLimitRows, 0, "10,000 unlisted requests must write 0 rows to rate_limits");
  assert.equal(host.squadronBudgetStatus(listedMs).used, 0, "listed squadron RPC share must stay untouched");
  assert.equal(host.budgetStatus().activeRuns, 0);
  assert.equal(host.budgetStatus().activeAudits, 0);

  // Listed squadron member pauses cleanly with full untouched reserve and limits.
  const listedPause = await call(`/v1/squadrons/${listedMs}/agent`, "PATCH", { paused: true }, memberToken);
  assert.equal(listedPause.status, 200);
  assert.equal(AgentStateViewSchema.parse(listedPause.body).state, "paused");
  assert.equal(readMemberCalls, 1);
});

test("AG-25 (ported round-6 reviewer proof): per-listed-squadron pause reserve isolates listed squadrons from each other, rejects unlisted with AGENT_NOT_OFFERED, and bounds verified-membership fallback to 300 s for pure pause only", async (t) => {
  const root = tempDir("agt02-ag25-");
  const clock = { time: NOW };
  const attackerA = Keypair.generate().publicKey.toBase58();
  const attackerB = Keypair.generate().publicKey.toBase58();
  const attackerC = Keypair.generate().publicKey.toBase58();
  const attackerD = Keypair.generate().publicKey.toBase58();
  const victim = Keypair.generate().publicKey.toBase58();
  const listedSquadA = Keypair.generate().publicKey.toBase58();
  const listedSquadB = Keypair.generate().publicKey.toBase58();
  const unlistedSquad = Keypair.generate().publicKey.toBase58();

  const config = loadConfig({
    PORT: "38127",
    RPC_URL: "http://127.0.0.1:9/",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://treasury.example",
    AGENT_SQUADRONS: `${listedSquadA},${listedSquadB}`,
  });
  const store = new Store(":memory:");
  t.after(() => store.close());

  let upstreamUnavailable = false;
  let upstreamReads = 0;
  const attackers = new Set([attackerA, attackerB, attackerC, attackerD]);
  const auth = new Auth(config, store, async (ms, who) => {
    upstreamReads++;
    if (upstreamUnavailable) throw new Error("upstream 503");
    if (attackers.has(who) && (ms === listedSquadA || ms === unlistedSquad)) {
      return { key: who, initiate: true, vote: true, execute: true };
    }
    if (who === victim && ms === listedSquadB) {
      return { key: who, initiate: true, vote: true, execute: true };
    }
    return null;
  }, () => clock.time);

  // Verify pauseMembershipFreshnessMs above 300 s is rejected!
  assert.throws(
    () => createAgentRouter({ config, store, auth }, null, { now: () => clock.time, pauseMembershipFreshnessMs: 300_001 }),
    /pauseMembershipFreshnessMs/,
    "verified membership fallback must never exceed 300 s",
  );

  const app = express();
  app.use(express.json());
  app.use("/v1", createAgentRouter({ config, store, auth }, null, {
    now: () => clock.time,
    pauseReservedRpcBudget: DEFAULT_PAUSE_RESERVED_RPC_BUDGET,
    pauseMembershipFreshnessMs: DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS,
  }));
  app.use(notFound);
  app.use(errorHandler);
  const server = createServer(app);
  const socketPath = join(root, "ag25.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));

  const sess = (a: Address) => store.issueSession(a, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!.token;
  const patch = (ms: Address, token: string, body: unknown) => new Promise<{ status: number; code?: string }>((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = request(
      { socketPath, path: `/v1/squadrons/${ms}/agent`, method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode!, code: text ? JSON.parse(text)?.error?.code : undefined });
        });
      },
    );
    req.on("error", reject);
    req.end(raw);
  });

  // 1. Unlisted squadron requests get 404 AGENT_NOT_OFFERED with 0 upstream reads.
  const tA = sess(attackerA), tB = sess(attackerB), tC = sess(attackerC), tD = sess(attackerD);
  const unlistedRes = await patch(unlistedSquad, tA, { paused: true });
  assert.equal(unlistedRes.status, AGENT_NOT_OFFERED_STATUS);
  assert.equal(unlistedRes.code, AGENT_NOT_OFFERED_CODE);
  assert.equal(upstreamReads, 0);

  // 2. AG-25 root cause (ported proof): 4 attacker sessions on LISTED squadA send 15 pure pauses each = 60 total,
  //    completely exhausting listedSquadA's 60/window pause reserve.
  for (const tok of [tA, tB, tC, tD]) {
    for (let i = 0; i < 15; i++) {
      await patch(listedSquadA, tok, { paused: true });
    }
  }
  assert.equal(upstreamReads, 60);

  // A cold member of LISTED squadB (never previously verified!) pauses cleanly: squadB's own 60/window reserve is untouched!
  const tVictim = sess(victim);
  const readsBeforeVictim = upstreamReads;
  const victimRes = await patch(listedSquadB, tVictim, { paused: true });
  assert.equal(upstreamReads, readsBeforeVictim + 1, "cold victim on listedSquadB must get a live upstream check from its own reserve");
  // host is null -> passing membership ends in 503 AGENT_UNAVAILABLE (NOT MEMBERSHIP_UNAVAILABLE!)
  assert.equal(victimRes.code, "AGENT_UNAVAILABLE");

  // 3. Verified membership fallback (<= 300 s) works ONLY for pure pause `{"paused":true}`, NEVER for unpause/duties/runNow!
  upstreamUnavailable = true;
  const fallbackPause = await patch(listedSquadB, tVictim, { paused: true });
  assert.equal(fallbackPause.code, "AGENT_UNAVAILABLE", "pure pause within 300 s must fall back to verified membership on upstream 503");

  for (const nonPurePause of [{ paused: false }, { duties: ["watch"] }, { runNow: true }]) {
    const res = await patch(listedSquadB, tVictim, nonPurePause);
    assert.equal(res.status, 503);
    assert.equal(res.code, "MEMBERSHIP_UNAVAILABLE", `non-pause ${JSON.stringify(nonPurePause)} must never use cached membership fallback`);
  }

  // After 300 s + 1 ms, fallback expires even for pure pause.
  clock.time += 300_001;
  const expiredPause = await patch(listedSquadB, tVictim, { paused: true });
  assert.equal(expiredPause.status, 503);
  assert.equal(expiredPause.code, "MEMBERSHIP_UNAVAILABLE");
});

test("AG-26: runNow enforces a per-squadron rate across all member sessions (after membership) without letting outsiders spend it, and members see 'budget spent, next window' in GET /agent/runs", async (t) => {
  const root = tempDir("agt02-ag26-http-");
  const clock = { time: NOW };
  const svm = makeSvm();
  const rpcHarness = makeLocalRpc(svm);

  // Create 13 member wallets on listed squadA, 1 member wallet on listed squadB, plus an outsider wallet.
  const membersA = Array.from({ length: 13 }, () => makeWallet());
  const memberB = makeWallet();
  const outsider = makeWallet();

  const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 27)) });
  const createKeyA = Keypair.generate();
  const [msPdaA] = multisig.getMultisigPda({ createKey: createKeyA.publicKey });
  const msA = msPdaA.toBase58();
  const issuedA = keys.create(msA);
  const squadA = setupMultisig(svm, {
    member: membersA[0]!.keypair,
    createKey: createKeyA,
    threshold: 1,
    timeLock: 0,
    members: [
      ...membersA.map(member => ({ key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() })),
      { key: new PublicKey(issuedA.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(new PublicKey(issuedA.key.address), 1_000_000_000n);
  svm.airdrop(squadA.vaultPda, 1_000_000_000n);

  const createKeyB = Keypair.generate();
  const [msPdaB] = multisig.getMultisigPda({ createKey: createKeyB.publicKey });
  const msB = msPdaB.toBase58();
  const issuedB = keys.create(msB);
  const squadB = setupMultisig(svm, {
    member: memberB.keypair,
    createKey: createKeyB,
    threshold: 1,
    timeLock: 0,
    members: [
      { key: memberB.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: new PublicKey(issuedB.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(new PublicKey(issuedB.key.address), 1_000_000_000n);
  svm.airdrop(squadB.vaultPda, 1_000_000_000n);

  const config = loadConfig({
    PORT: "38128",
    RPC_URL: "http://127.0.0.1:9/",
    DATABASE_PATH: ":memory:",
    SIWS_ORIGIN: "https://treasury.example",
    RATE_LIMIT_WINDOW_MS: "60000",
    AGENT_SQUADRONS: `${msA},${msB}`,
  });
  const store = new Store(":memory:");
  t.after(() => store.close());
  const membersASet = new Set(membersA.map((w) => w.address));
  const auth = new Auth(config, store, async (ms, addr) => {
    if (ms === msA && membersASet.has(addr)) return { key: addr, initiate: true, vote: true, execute: true };
    if (ms === msB && addr === memberB.address) return { key: addr, initiate: true, vote: true, execute: true };
    return null;
  }, () => clock.time);
  const core: CoreServices = { config, store, auth };

  // Tight per-squadron RPC share (12 calls/window) so 4 runs spend msA's share cleanly and record "budget spent, next window".
  const host = createAgentHost(core, {
    allowedSquadrons: [msA, msB],
    rpc: rpcHarness.rpc,
    keys,
    hostRpcCallBudgetPerWindow: 24,
    minSquadronRpcSharePerWindow: 12,
    hostRpcBudgetWindowMs: 60_000,
    runRpcCallBudget: 12,
    minRunIntervalMs: 0,
    now: () => clock.time,
    coingecko: makeCoinGecko(() => clock.time),
    swap: swapPlanner,
    source: {
      snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [m === msA ? issuedA.key.address : issuedB.key.address] }),
      balances: async (snap) => thinBalances(snap.multisig === msA ? squadA.vaultPda.toBase58() : squadB.vaultPda.toBase58()),
      positions: async () => [],
    },
  });
  t.after(() => host.close());

  await host.putPolicy(msA, await signPolicy(msA, membersA[0]!, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } }), { principal: membersA[0]!.address });
  await host.putPolicy(msB, await signPolicy(msB, memberB, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } }), { principal: memberB.address });

  const app = express();
  app.use(express.json());
  app.use("/v1", createAgentRouter(core, host, {
    now: () => clock.time,
    runNowSquadronRateMax: DEFAULT_RUN_NOW_SQUADRON_RATE_MAX,
  }));
  app.use(notFound);
  app.use(errorHandler);
  const server = createServer(app);
  const socketPath = join(root, "ag26-http.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));

  const call = (path: string, method: string, body: unknown, token: string) =>
    new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: unknown }>((resolve, reject) => {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        { socketPath, path, method, headers: { ...(bytes !== undefined ? { "content-type": "application/json" } : {}), authorization: `Bearer ${token}` } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      req.end(bytes);
    });
  const tokenOf = (a: Address) => store.issueSession(a, randomBytes(12).toString("hex"), clock.time + 300_000, clock.time + 86_400_000)!.token;

  // 1. 13 distinct member sessions send runNow to msA: ONLY DEFAULT_RUN_NOW_SQUADRON_RATE_MAX (6) pass; the 7th..13th get 429!
  let okCount = 0;
  let limitedCount = 0;
  for (const w of membersA) {
    const res = await call(`/v1/squadrons/${msA}/agent`, "PATCH", { runNow: true }, tokenOf(w.address));
    if (res.status === 200) okCount++;
    else if (res.status === 429) {
      assert.ok(Number(res.headers["retry-after"]) >= 1);
      assert.equal(ApiErrorSchema.parse(res.body).error.code, "RATE_LIMITED");
      limitedCount++;
    } else {
      assert.fail(`unexpected status ${res.status}: ${JSON.stringify(res.body)}`);
    }
  }
  assert.equal(okCount, DEFAULT_RUN_NOW_SQUADRON_RATE_MAX, "per-squadron runNow cap must stop 13 member wallets at 6/window");
  assert.equal(limitedCount, 13 - DEFAULT_RUN_NOW_SQUADRON_RATE_MAX);

  // 2. Members of msA see "budget spent, next window" in GET /v1/squadrons/:msA/agent/runs!
  const runsRes = await call(`/v1/squadrons/${msA}/agent/runs`, "GET", undefined, tokenOf(membersA[0]!.address));
  assert.equal(runsRes.status, 200);
  const runsA = AgentRunRecordSchema.array().parse(runsRes.body);
  assert.ok(
    runsA.some((r) => r.status === "error" && /budget spent, next window/i.test(r.error ?? "")),
    `members must see "budget spent, next window" in the run list; got: ${JSON.stringify(runsA.map((r) => ({ status: r.status, error: r.error })))}`,
  );

  // 3. Outsider sending runNow to msB gets 403 NOT_A_MEMBER and spends ZERO of msB's per-squadron runNow quota!
  const outTok = tokenOf(outsider.address);
  for (let i = 0; i < 6; i++) {
    const r = await call(`/v1/squadrons/${msB}/agent`, "PATCH", { runNow: true }, outTok);
    assert.equal(r.status, 403);
    assert.equal(ApiErrorSchema.parse(r.body).error.code, "NOT_A_MEMBER");
  }
  // Real member of msB still runs cleanly and its own RPC share is completely untouched by msA!
  const memberBTok = tokenOf(memberB.address);
  const runBRes = await call(`/v1/squadrons/${msB}/agent`, "PATCH", { runNow: true }, memberBTok);
  assert.equal(runBRes.status, 200);
  const runsB = AgentRunRecordSchema.array().parse((await call(`/v1/squadrons/${msB}/agent/runs`, "GET", undefined, memberBTok)).body);
  assert.equal(runsB[0]!.status, "advised", "msB run must succeed cleanly even while msA's share and runNow quota are spent");
});

test("acknowledgement never revives an older resume delayed in member verification", async t => {
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const f = await startFixtureServer(t, { onMembership: async () => {
    if (!hold) return;
    hold = false;
    checking.resolve();
    await release.promise;
  } });
  const headers = await f.login(f.member);
  const path = `/v1/squadrons/${f.multisigAddr}/agent`;
  assert.equal((await f.call(path, "PATCH", { paused: true }, headers)).status, 200);
  hold = true;
  const stale = f.call(path, "PATCH", { paused: false, duties: ["briefing"] }, headers);
  await Promise.race([checking.promise, stale]);
  const pause = await f.call(path, "PATCH", { paused: true }, headers);
  release.resolve();
  assert.equal(pause.status, 200);
  const refused = await stale;
  assert.equal(refused.status, 409);
  assert.equal(ApiErrorSchema.parse(refused.body).error.code, "AGENT_CHANGED");
  assert.equal((await f.host.getAgent(f.multisigAddr))?.state, "paused");
  assert.equal(f.host.store.getProfile(f.multisigAddr), null);
});

test("acknowledgement requires the current paired member and an unexpired session at commit", async t => {
  let offline = false;
  const f = await startFixtureServer(t, { onMembership: async () => {
    if (offline) throw new Error("Membership provider offline");
  } });
  const ordinary = await f.login(f.member);
  const removed = await f.login(f.member2);
  const path = `/v1/squadrons/${f.multisigAddr}/agent`;
  // The first member provider accepts member2. The paired account no longer lists it.
  const denied = await f.call(path, "PATCH", { duties: [] }, removed);
  assert.equal(denied.status, 403);
  assert.equal(ApiErrorSchema.parse(denied.body).error.code, "NOT_A_MEMBER");
  offline = true;
  assert.equal((await f.call(path, "PATCH", { paused: true }, removed)).status, 503, "removed member must not retain a pause fallback");
  offline = false;
  const balance = f.rpcHarness.rpc.getAccount;
  f.rpcHarness.rpc.getAccount = async (...args) => {
    f.clock.time += 7 * 86_400_000;
    return balance(...args);
  };
  const expired = await f.call(path, "PATCH", { duties: [] }, ordinary);
  assert.equal(expired.status, 401);
  assert.equal(f.host.store.getProfile(f.multisigAddr), null);
});

test("acknowledgement preserves a recorded advisory run when a later status read fails", async t => {
  const f = await startFixtureServer(t, { threshold: 2 });
  const headers = await f.login(f.member);
  const path = `/v1/squadrons/${f.multisigAddr}/agent`;
  await f.host.putPolicy(f.multisigAddr, await signPolicy(f.multisigAddr, f.member));
  const run = f.host.runNow.bind(f.host);
  const balance = f.rpcHarness.rpc.getAccount;
  const recorded = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  f.host.runNow = async address => {
    starts++;
    const record = await run(address);
    recorded.resolve();
    await release.promise;
    f.rpcHarness.rpc.getAccount = async () => { throw new Error("Balance unavailable"); };
    return record;
  };
  const request = f.call(path, "PATCH", { runNow: true }, headers);
  await Promise.race([recorded.promise, request]);
  const duplicate = await f.call(path, "PATCH", { runNow: true }, headers);
  const pause = await f.call(path, "PATCH", { paused: true }, headers);
  release.resolve();
  assert.equal(duplicate.status, 409);
  assert.equal(ApiErrorSchema.parse(duplicate.body).error.code, "AGENT_BUSY");
  assert.equal(pause.status, 200);
  const response = await request;
  assert.equal(response.status, 200);
  const agent = AgentStateViewSchema.parse(response.body);
  assert.equal(agent.state, "paused");
  assert.equal(agent.policyApproval, undefined);
  assert.equal(agent.pendingPolicyApproval, undefined);
  assert.equal(agent.policySummary, undefined);
  const [runRecord] = f.host.listRuns(f.multisigAddr);
  assert.equal(starts, 1);
  assert.equal(runRecord?.status, "advised");
  assert.equal(runRecord?.runId, agent.lastRunId);
  assert.equal(runRecord?.at, agent.lastRunAt);
  assert.deepEqual(agent.runReceipt, { state: "recorded", runId: runRecord?.runId, at: runRecord?.at, statusRead: "before" });
  assert.equal(f.rpcHarness.sent.length, 0);
  f.rpcHarness.rpc.getAccount = balance;
  assert.equal((await f.host.getAgent(f.multisigAddr))?.state, "paused");
});

test("acknowledgement separates an uncertain run from a refusal and a completed combined request", async t => {
  const f = await startFixtureServer(t, { threshold: 2, runNowRateMax: 6 });
  const headers = await f.login(f.member);
  const path = `/v1/squadrons/${f.multisigAddr}/agent`;
  await f.host.patchAgent(f.multisigAddr, { paused: true });
  const run = f.host.runNow.bind(f.host);
  const action = { paused: false, duties: ["briefing"], runNow: true };
  const refused = await f.call(path, "PATCH", action, headers);
  assert.equal(refused.status, 409);
  assert.equal(ApiErrorSchema.parse(refused.body).error.code, "POLICY_REQUIRED");
  await f.host.putPolicy(f.multisigAddr, await signPolicy(f.multisigAddr, f.member));
  f.host.runNow = async () => { throw new Error("Unexpected interruption"); };
  const uncertain = await f.call(path, "PATCH", action, headers);
  assert.equal(uncertain.status, 503);
  const error = ApiErrorSchema.parse(uncertain.body).error;
  assert.equal(error.code, "AGENT_RUN_UNCERTAIN");
  assert.match(error.message, /history/);
  assert.equal((await f.host.getAgent(f.multisigAddr))?.state, "paused");
  assert.equal(f.host.store.getProfile(f.multisigAddr), null);
  f.host.runNow = run;
  const success = await f.call(path, "PATCH", action, headers);
  assert.equal(success.status, 200);
  const profile = AgentStateViewSchema.parse(success.body);
  assert.equal(profile.state, "active");
  assert.deepEqual(profile.duties, ["briefing"]);
  assert.deepEqual(profile.runReceipt, { state: "recorded", runId: profile.lastRunId, at: profile.lastRunAt, statusRead: "after" });
  assert.equal(f.host.listRuns(f.multisigAddr).length, 1);
  assert.equal(f.host.getRun(f.multisigAddr, profile.lastRunId!)?.status, "advised");
  assert.equal(f.rpcHarness.sent.length, 0);
});

test("acknowledgement never substitutes a different stored run for an uncertain combined request", async t => {
  const f = await startFixtureServer(t, { threshold: 2 });
  const headers = await f.login(f.member);
  const path = `/v1/squadrons/${f.multisigAddr}/agent`;
  await f.host.patchAgent(f.multisigAddr, { paused: true });
  await f.host.putPolicy(f.multisigAddr, await signPolicy(f.multisigAddr, f.member));
  const run = f.host.runNow.bind(f.host);
  f.host.runNow = async multisig => ({ ...await run(multisig), runId: "unrecorded" });
  const response = await f.call(path, "PATCH", { paused: false, duties: ["briefing"], runNow: true }, headers);
  assert.equal(response.status, 503);
  assert.equal(ApiErrorSchema.parse(response.body).error.code, "AGENT_RUN_UNCERTAIN");
  assert.equal((await f.host.getAgent(f.multisigAddr))?.state, "paused");
  assert.equal(f.host.store.getProfile(f.multisigAddr), null);
  assert.equal(f.host.listRuns(f.multisigAddr).length, 1);
  assert.equal(f.rpcHarness.sent.length, 0);
});
