import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { ApiErrorSchema, BriefingSchema, SessionResponseSchema } from "@opensquadron/contracts";
import type {
  AccountInfo, Address, InnerPlan, MarketData, RpcClient, Sig, SignatureStatus, ValuedBalance,
} from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentRunRecordSchema, OAuthAuthorizationServerMetadataSchema, OAuthProtectedResourceMetadataSchema,
  PolicySchema, agentMemo,
} from "@opensquadron/contracts/agentic";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@opensquadron/agent";
import { computeInputsHash, signProposalOnly } from "@opensquadron/agent/server";
import type { SwapPlanRequest } from "@opensquadron/agent";
import { policySigningMessage, preparePolicy } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadProposals, loadSquadron, vaultPda } from "@opensquadron/squads";
import { advance, approve, createVaultTransaction, makeSvm, propose, requireSuccess, sendV0, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import { SQUADS_PROGRAM_ID, decodeTransactionAccount, parseTransaction, squadsInstructionName } from "@opensquadron/txcheck";
import { AgentKeyError, AgentKeyService, addMemberAction, type AgentKeyInfo } from "../agent-host/keys/index.ts";
import { AgentHost, AgentStateViewSchema, type AgentKeyServiceLike } from "../agent-host/runner/index.ts";
import { localRpc } from "../watcher/test-rpc.ts";
import { fakeTelegram } from "../notify/fakeTelegram.spec.ts";
import { createServerAgentHost } from "./agent.ts";
import { createConfiguredPerpsVenues } from "../agent-host/runner/index.ts";
import { historyRpc } from "../agent-host/runner/tests/history-rpc.ts";
import { Auth } from "./auth.ts";
import { encodeBase58 } from "./base58.ts";
import { loadConfig, startServer } from "./index.ts";
import { Store } from "./store.ts";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const ORIGIN = "https://treasury.example";
const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();
const THIN_MINT = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (3 * 31 + i * 7) % 256)).toBase58();
const THIN_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (5 * 31 + i * 7) % 256)).toBase58();

// A loopback RPC that refuses connections and an in-memory database: nothing leaves this host.
const baseConfig = (overrides: NodeJS.ProcessEnv = {}) => loadConfig({
  PORT: "38002",
  DATABASE_PATH: ":memory:",
  SIWS_ORIGIN: ORIGIN,
  RPC_URL: "http://127.0.0.1:9/",
  ...overrides,
});

function callSocket(
  socketPath: string,
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const bytes = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: {
          ...(bytes === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on("error", reject);
    req.end(bytes);
  });
}

function makeWallet() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  const address = keypair.publicKey.toBase58();
  return {
    keypair,
    address,
    signBytes: (message: Uint8Array) => edSign(null, message, privateKey),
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

function makeFullSvmRpc(svm: Svm) {
  const base = localRpc(svm);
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
    getAccount: (address: Address) => base.getAccount(address),
    getAccounts: (addresses: Address[]) => base.getAccounts(addresses),
    readVerified: (addresses: Address[]) => base.readVerified(addresses),
    async getProgramAccounts(programId: Address, filters: readonly ({ memcmp: { offset: number; bytesB58: string } } | { dataSize: number })[]) {
      const sl = accountFilters("SpendingLimit")[0]!;
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) return [];
      return base.getProgramAccounts(programId, [...filters]);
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
    async getSolBalance(address: Address) {
      const a = readAccount(address);
      return { value: a?.lamports ?? "0", slot: Number(svm.getClock().slot) };
    },
    async getTokenBalances() { return []; },
  } as unknown as RpcClient;
  return { rpc, sent };
}

function makeCoinGecko(nowRef: () => number): MarketData {
  const prices: Record<string, string> = { SOL: "150", [USDC_MINT]: "1", [THIN_MINT]: "0.02" };
  const reserves: Record<string, string> = { [WRAPPED_SOL_MINT]: "40000000", [THIN_MINT]: "400000" };
  return {
    id: "coingecko",
    attribution: { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" },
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

test("hosted briefing uses additional vaults from the same read configuration exactly once", async t => {
  const { multisig, rpc } = historyRpc(0n, []);
  const env = { AGENT_SQUADRONS: multisig, READ_VAULT_INDEXES: "255, 0, 255" };
  const config = baseConfig(env);
  const store = new Store(":memory:");
  t.after(() => store.close());
  const core = { config, store, env, auth: new Auth(config, store, async () => null, () => NOW) };
  const seen: string[] = [];
  rpc.getSolBalance = async owner => {
    seen.push(owner);
    return { value: "0", source: "chain", observedAt: NOW, stale: false };
  };
  rpc.getTokenBalances = async () => [];
  const venues = createConfiguredPerpsVenues().map(venue => ({
    ...venue, positions: async () => [], positionsWithEvidence: async () => ({ positions: [], observedAt: NOW }),
  }));
  const host = createServerAgentHost(core, { rpc, env, venues, now: () => NOW, keys: null, log() {} });
  host.store.saveProfile(multisig, { duties: ["briefing"], updatedAt: NOW });
  await host.pollAll();
  assert.deepEqual(seen.sort(), [vaultPda(multisig, 0), vaultPda(multisig, 255)].sort());
  assert.equal((await host.briefingStore.latest(multisig))?.briefing.nav.navUsd, "0.00");
  await host.close();
});

test("server starts and stops cleanly without an agent key and shares one host with agent routes", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "server.sock");
  const wallet = makeWallet();
  const multisigAddr = "11111111111111111111111111111112" as Address;

  const runtime = await startServer(baseConfig({ AGENT_SQUADRONS: multisigAddr }), {
    socketPath,
    now: () => NOW,
    readMember: async (ms, key) => ms === multisigAddr && key === wallet.address ? { key, initiate: true, vote: true, execute: true } : null,
    agent: { env: { AGENT_SQUADRONS: multisigAddr } },
  });
  t.after(() => runtime.close());

  assert.ok(runtime.agentHost instanceof AgentHost);
  assert.equal(runtime.core.agentHost, runtime.agentHost, "core and routes must share the exact same AgentHost");
  assert.equal(runtime.agentHost.hasKeys, false);
  assert.equal((await callSocket(socketPath, "/v1/health")).status, 200);

  const session = SessionResponseSchema.parse((await callSocket(socketPath, "/v1/session", "POST", wallet.siwsProof())).body);
  const authHeaders = { authorization: `Bearer ${session.token}` };

  // A disabled key service is distinct from an offered agent awaiting registration.
  const status = await callSocket(socketPath, `/v1/squadrons/${multisigAddr}/agent`);
  assert.equal(status.status, 503);
  assert.equal(ApiErrorSchema.parse(status.body).error.code, "AGENT_UNAVAILABLE");
  const postRes = await callSocket(socketPath, `/v1/squadrons/${multisigAddr}/agent`, "POST", {}, authHeaders);
  assert.equal(postRes.status, 503);
  assert.equal(ApiErrorSchema.parse(postRes.body).error.code, "AGENT_UNAVAILABLE");
  const patchRes = await callSocket(socketPath, `/v1/squadrons/${multisigAddr}/agent`, "PATCH", { paused: true }, authHeaders);
  assert.equal(patchRes.status, 503);
  assert.equal(ApiErrorSchema.parse(patchRes.body).error.code, "AGENT_UNAVAILABLE");
  assert.equal((await callSocket(socketPath, `/v1/squadrons/${multisigAddr}/agent/briefings/latest`, "GET", undefined, authHeaders)).status, 404);
  const listRes = await callSocket(socketPath, `/v1/squadrons/${multisigAddr}/agent/briefings`, "GET", undefined, authHeaders);
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body, []);

  await runtime.close();
  assert.equal(runtime.server.listening, false);
});

test("server starts and stops cleanly with an agent key and no policy", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-on-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { AGENT_KEY_SECRET: randomBytes(32).toString("hex"), AGENT_KEYS_DIR: join(dir, "keys") };
  // A squadron with an agent key but no policy: every poll skips watch cleanly, start-up does not depend on it.
  AgentKeyService.fromEnv(env).create("11111111111111111111111111111111" as Address);
  const socketPath = join(dir, "server.sock");
  const runtime = await startServer(baseConfig(), { socketPath, agent: { env, intervalMs: 100 } });
  t.after(() => runtime.close());

  assert.ok(runtime.agentHost instanceof AgentHost);
  assert.equal(runtime.agentHost.hasKeys, true);
  assert.equal((await callSocket(socketPath, "/v1/health")).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(await runtime.agentHost.pollAll(), { squadrons: 0, proposed: 0, advised: 0, errors: [] });
  await runtime.close();
  assert.equal(runtime.server.listening, false);
});

test("full fixture server wires one host, auditor verdict notification with body, briefing store/routes, and non-blocking watcher breach trigger", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-wire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "server.sock");
  const dbPath = join(dir, "opensquadron.sqlite");
  const keysDir = join(dir, "agent-keys");
  const briefingsDir = join(dir, "agent-briefings");

  const svm = makeSvm();
  const rpcHarness = makeFullSvmRpc(svm);
  const human1 = makeWallet();
  const human2 = makeWallet();
  const outsider = makeWallet();

  // Squadron A: full agent (threshold 2, Initiate-only agent key, policy + briefing + watcher triggers).
  const createKeyA = Keypair.generate();
  const [multisigPdaA] = multisig.getMultisigPda({ createKey: createKeyA.publicKey });
  const multisigA = multisigPdaA.toBase58();
  const env = {
    AGENT_KEY_SECRET: randomBytes(32).toString("hex"),
    AGENT_KEYS_DIR: keysDir,
    AGENT_BRIEFINGS_DIR: briefingsDir,
  };
  const issuedA = AgentKeyService.fromEnv(env).create(multisigA);
  const squadA = setupMultisig(svm, {
    member: human1.keypair,
    createKey: createKeyA,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: human1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: human2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: new PublicKey(issuedA.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(new PublicKey(issuedA.key.address), 1_000_000_000n);
  svm.airdrop(squadA.vaultPda, 1_000_000_000n);

  // Squadron B: auditor-only (NO agent key, NO policy, subscribed to audit.verdict on Telegram).
  const squadB = setupMultisig(svm, { member: human1.keypair });
  const multisigB = squadB.multisigPda.toBase58();
  svm.airdrop(squadB.vaultPda, 10_000_000_000n);

  let now = NOW;
  const telegramSent: { chat_id: string; text: string }[] = [];
  const bot = fakeTelegram();
  let slowGate: Promise<void> | null = null;
  let activeBalanceCalls = 0;
  let maxConcurrentBalanceCalls = 0;
  let enteredSlowRun = Promise.withResolvers<void>();

  const runtime = await startServer(
    baseConfig({
      DATABASE_PATH: dbPath,
      TELEGRAM_BOT_TOKEN: bot.config.botToken,
      TELEGRAM_BOT_USERNAME: bot.pairing.username,
      TELEGRAM_WEBHOOK_SECRET: bot.pairing.webhookSecret,
      HELIUS_RPC_URL: "https://a.test",
      ORBITFLARE_RPC_URL: "https://b.test",
      WATCHER_POLL_INTERVAL_MS: "600000",
    }),
    {
      socketPath,
      now: () => now,
      readMember: async (ms, key) => {
        if ((ms === multisigA || ms === multisigB) && (key === human1.address || key === human2.address)) {
          return { key, initiate: true, vote: true, execute: true };
        }
        return null;
      },
      notifications: { rpc: rpcHarness.rpc },
      fetcher: async (url, init) => {
        assert.ok(String(url) === "https://api.telegram.org/bot" + bot.config.botToken + "/sendMessage");
        telegramSent.push(JSON.parse(init!.body as string) as { chat_id: string; text: string });
        return Response.json({ ok: true });
      },
      agent: {
        env: { ...env, AGENT_SQUADRONS: `${multisigA},${multisigB}` },
        intervalMs: 600_000,
        briefingIntervalMs: 86_400_000,
        rpc: rpcHarness.rpc,
        auditRpc: rpcHarness.rpc,
        source: {
          snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: m === multisigA ? [issuedA.key.address] : [] }),
          balances: async (snap) => {
            if (snap.multisig === multisigA && slowGate) {
              activeBalanceCalls++;
              maxConcurrentBalanceCalls = Math.max(maxConcurrentBalanceCalls, activeBalanceCalls);
              enteredSlowRun.resolve();
              try {
                await slowGate;
              } finally {
                activeBalanceCalls--;
              }
            }
            if (snap.multisig === multisigA) return thinBalances(squadA.vaultPda.toBase58());
            return [{ holder: "vault", vaultIndex: 0, owner: squadB.vaultPda.toBase58(), asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "10000000000" }];
          },
          positions: async () => [],
        },
        coingecko: makeCoinGecko(() => now),
        market: makeCoinGecko(() => now),
        swap: swapPlanner,
        proposals: async (snap) => {
          const rows = await loadProposals(rpcHarness.rpc, snap.multisig, { limit: 50, minContextSlot: snap.slot });
          return rows.map((p) => ({ index: p.index, status: p.status, stale: p.stale, creator: p.creator }));
        },
      },
    },
  );
  t.after(() => runtime.close());

  // 1. One host shared across core, scheduler, watcher and HTTP routes.
  assert.equal(runtime.core.agentHost, runtime.agentHost);
  assert.ok(runtime.notifications.runtime);

  const h1Session = SessionResponseSchema.parse((await callSocket(socketPath, "/v1/session", "POST", human1.siwsProof(now))).body);
  const h2Session = SessionResponseSchema.parse((await callSocket(socketPath, "/v1/session", "POST", human2.siwsProof(now))).body);
  const outSession = SessionResponseSchema.parse((await callSocket(socketPath, "/v1/session", "POST", outsider.siwsProof(now))).body);
  const h1Headers = { authorization: `Bearer ${h1Session.token}` };
  const h2Headers = { authorization: `Bearer ${h2Session.token}` };
  const outHeaders = { authorization: `Bearer ${outSession.token}` };

  // 2. Auditor duty (AGT-05): Squadron B has NO signing key and NO policy, only an audit.verdict subscription.
  runtime.notifications.runtime.store.register(human1.address, {
    multisig: multisigB,
    channel: "telegram",
    target: "99999",
    events: ["audit.verdict"],
  }, { scope: bot.binding.scope, registeredAt: now });
  const recipient = Keypair.generate().publicKey;
  createVaultTransaction(svm, squadB, [new TransactionInstruction({
    programId: SystemProgram.programId,
    data: systemTransferData(500_000_000n),
    keys: [
      { pubkey: squadB.vaultPda, isSigner: true, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: true },
    ],
  })]);
  requireSuccess(propose(svm, squadB));

  // The auditor produces one private alert. The verdict stays in the signed-in app.
  await runtime.notifications.runtime.watcher.poll();
  await runtime.agentHost.drain();
  const flushAudit = await runtime.notifications.runtime.notifier.flush();
  assert.equal(flushAudit.delivered, 1);
  assert.equal(telegramSent.length, 1);
  assert.equal(telegramSent[0]!.chat_id, "99999");
  assert.equal(telegramSent[0]!.text, "OpenSquadron\nOpen the app to review an update.");
  assert.doesNotMatch(JSON.stringify(telegramSent[0]), /Review — Proposal #1|First payment to a new recipient/);

  // Repeat poll and scheduled audit produce ZERO duplicate notifications.
  await runtime.notifications.runtime.watcher.poll();
  await runtime.agentHost.pollAll();
  await runtime.agentHost.drain();
  assert.equal((await runtime.notifications.runtime.notifier.flush()).delivered, 0);
  assert.equal(telegramSent.length, 1);

  // 3. Store signed policy on Squadron A via HTTP PUT /policy (uses the SAME single AgentHost).
  const pol = await signPolicy(multisigA, human1);
  const putPol = await callSocket(socketPath, `/v1/squadrons/${multisigA}/policy`, "PUT", pol, h1Headers);
  assert.equal(putPol.status, 200);
  // AG-18: before threshold 2 is reached, policy is strictly pending (not active).
  assert.equal(runtime.agentHost.getPolicy(multisigA), null);
  assert.equal(runtime.agentHost.getPendingPolicy(multisigA)?.hash, pol.hash);

  // 4. Briefing duty (AGT-06): pollAll writes a template briefing to FileBriefingStore; member-gated routes serve it.
  now += 60_000;
  await runtime.agentHost.pollAll();
  const briefingFiles = readdirSync(briefingsDir);
  assert.equal(briefingFiles.length, 1);
  assert.equal(statSync(join(briefingsDir, briefingFiles[0]!)).mode & 0o077, 0);

  // Unauthenticated and non-member reads are refused.
  assert.equal((await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings/latest`)).status, 401);
  assert.equal((await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings/latest`, "GET", undefined, outHeaders)).status, 403);
  assert.equal((await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings`, "GET", undefined, outHeaders)).status, 403);

  const latestRes = await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings/latest`, "GET", undefined, h1Headers);
  assert.equal(latestRes.status, 200);
  const latestBriefing = BriefingSchema.parse(latestRes.body);
  assert.equal(latestBriefing.multisig, multisigA);
  assert.equal(latestBriefing.summary?.writer, "template", "model summary must stay off");

  const listRes = await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings`, "GET", undefined, h1Headers);
  assert.equal(listRes.status, 200);
  const briefingList = BriefingSchema.array().parse(listRes.body);
  assert.equal(briefingList.length, 1);
  assert.equal(briefingList[0]!.id, latestBriefing.id);

  const byIdRes = await callSocket(socketPath, `/v1/squadrons/${multisigA}/agent/briefings/${latestBriefing.id}`, "GET", undefined, h1Headers);
  assert.equal(byIdRes.status, 200);
  assert.deepEqual(BriefingSchema.parse(byIdRes.body), latestBriefing);

  // 5. Watcher breach event trigger (Point 4):
  // Before second voter co-signs (threshold 2), a watcher breach starts 1 run that advises and proposes nothing (AG-2).
  const runsBeforeWait = runtime.agentHost.listRuns(multisigA).length;
  now += 10_000;
  runtime.notifications.runtime.emit({ kind: "watcher.balance", multisig: multisigA, detail: "breach:singleAsset" });
  await runtime.agentHost.drain();
  const runsAfterWait = runtime.agentHost.listRuns(multisigA);
  assert.equal(runsAfterWait.length, runsBeforeWait + 1);
  assert.equal(runsAfterWait[0]!.status, "advised");
  assert.equal(runsAfterWait[0]!.trigger, "watcher.balance:breach:singleAsset");
  assert.equal(rpcHarness.sent.length, 0);

  // Second voter co-signs policy via HTTP POST /policy/signatures -> threshold met.
  const coSignRes = await callSocket(
    socketPath,
    `/v1/squadrons/${multisigA}/policy/signatures`,
    "POST",
    { hash: pol.hash, signedBy: human2.address, sig: human2.signMessage(policySigningMessage(multisigA, pol)) },
    h2Headers,
  );
  assert.equal(coSignRes.status, 201);

  // Watcher breach event now starts EXACTLY ONE run and creates proposal #1 on LiteSVM!
  now += 10_000;
  runtime.notifications.runtime.emit({ kind: "watcher.balance", multisig: multisigA, detail: "breach:singleAsset" });
  await runtime.agentHost.drain();
  const runsAfterPropose = runtime.agentHost.listRuns(multisigA);
  assert.equal(runsAfterPropose.length, runsAfterWait.length + 1);
  const proposedRun = AgentRunRecordSchema.parse(runsAfterPropose[0]);
  assert.equal(proposedRun.status, "proposed");
  assert.equal(proposedRun.trigger, "watcher.balance:breach:singleAsset");
  assert.equal(rpcHarness.sent.length, 1);

  // Repeat watcher breach event is deduped (0 additional proposals).
  now += 10_000;
  runtime.notifications.runtime.emit({ kind: "watcher.balance", multisig: multisigA, detail: "breach:singleAsset" });
  await runtime.agentHost.drain();
  assert.equal(rpcHarness.sent.length, 1);

  // 6. Slow run never blocks the watcher loop, and runs stay strictly one at a time per squadron.
  const releaseSlow = Promise.withResolvers<void>();
  slowGate = releaseSlow.promise;
  enteredSlowRun = Promise.withResolvers<void>();
  now += 10_000;
  runtime.notifications.runtime.emit({ kind: "watcher.balance", multisig: multisigA, detail: "slow-1" });
  runtime.notifications.runtime.emit({ kind: "watcher.balance", multisig: multisigA, detail: "slow-2" });
  await enteredSlowRun.promise;

  // Watcher poll completes immediately while the slow agent run is still blocked.
  const pollWhileSlow = await runtime.notifications.runtime.watcher.poll();
  assert.equal(pollWhileSlow.errors.length, 0);
  assert.equal(activeBalanceCalls, 1, "only one run may execute at a time per squadron");

  releaseSlow.resolve();
  slowGate = null;
  await runtime.agentHost.drain();
  assert.equal(maxConcurrentBalanceCalls, 1, "concurrent runs for the same squadron must never overlap");

  await runtime.close();
  assert.equal(runtime.server.listening, false);
});

test("AG-11: createServerAgentHost wires two-endpoint executeSignature by default so approve+execute+close between runs unblocks tranche 2", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-ag11-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const svm = makeSvm();
  const human = makeWallet();
  const createKey = Keypair.generate();
  const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const msAddr = msPda.toBase58();
  const env = {
    AGENT_KEY_SECRET: randomBytes(32).toString("hex"),
    AGENT_KEYS_DIR: join(dir, "keys"),
    AGENT_SQUADRONS: msAddr,
    READ_RPC_SECONDARY: "https://rpc-secondary.test",
  };
  const issued = AgentKeyService.fromEnv(env).create(msAddr);
  const squad = setupMultisig(svm, {
    member: human.keypair,
    createKey,
    threshold: 1,
    timeLock: 0,
    members: [
      { key: human.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);

  const primaryUrl = "https://rpc-primary.test";
  const secondaryUrl = env.READ_RPC_SECONDARY;
  const txLog = new Map<Sig, { slot: number; bytesB64: string; accounts: Set<Address> }>();
  const statuses = new Map<Sig, SignatureStatus>();
  const readAccount = (address: Address): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, dataB64: a.data.toString("base64"), slot: Number(svm.getClock().slot) }
      : null;
  };
  const recordTx = (tx: VersionedTransaction, slot: number) => {
    const sig = encodeBase58(tx.signatures[0]!);
    const bytes = tx.serialize();
    const parsed = parseTransaction(bytes);
    txLog.set(sig, { slot, bytesB64: Buffer.from(bytes).toString("base64"), accounts: new Set(parsed.message.staticKeys) });
    statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: null });
    return sig;
  };
  const rpc = {
    endpoint: primaryUrl,
    async getAccount(a: Address) { return readAccount(a); },
    async getAccounts(as: Address[]) { return as.map(readAccount); },
    async readVerified(addresses: Address[]) {
      const accounts = addresses.map(readAccount);
      const receipts = accounts.flatMap((a) =>
        a
          ? [{ address: a.address, slot: a.slot, dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex") }]
          : [],
      );
      return { accounts, read: { accounts: receipts, endpoints: [primaryUrl, secondaryUrl] as [string, string], match: true } };
    },
    async getProgramAccounts() { return []; },
    async getLatestBlockhash() { return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999, slot: Number(svm.getClock().slot) }; },
    async simulate() { return { err: null, logs: [], unitsConsumed: 50_000, slot: Number(svm.getClock().slot) }; },
    async send(txB64: string): Promise<Sig> {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
      const res = svm.sendTransaction(tx);
      const slot = Number(svm.getClock().slot);
      advance(svm);
      if ("err" in res) throw new Error(res.toString());
      return recordTx(tx, slot);
    },
    async getSignatureStatuses(sigs: Sig[]) { return sigs.map((s) => statuses.get(s) ?? null); },
  } as unknown as RpcClient;

  const seenEndpoints = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    seenEndpoints.add(String(input));
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
    if (body.method === "getSignaturesForAddress") {
      const addr = body.params[0] as Address;
      const items = [...txLog.entries()]
        .filter(([, entry]) => entry.accounts.has(addr))
        .reverse()
        .map(([signature, entry]) => ({ signature, slot: entry.slot, err: null, confirmationStatus: "confirmed" }));
      return Response.json({ jsonrpc: "2.0", id: 1, result: items });
    }
    if (body.method === "getTransaction") {
      const sig = body.params[0] as Sig;
      const entry = txLog.get(sig);
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: entry ? { slot: entry.slot, meta: { err: null }, transaction: [entry.bytesB64, "base64"] } : null,
      });
    }
    throw new Error(`Unexpected RPC call ${body.method}`);
  };

  let now = NOW;
  const cfg = baseConfig({ RPC_URL: primaryUrl, READ_RPC_SECONDARY: secondaryUrl });
  const store = new Store(":memory:");
  t.after(() => store.close());
  const core = { config: cfg, store, auth: new Auth(cfg, store, async () => null, () => now), env };
  // Notice: executeSignature is NOT passed — createServerAgentHost wires it automatically!
  const host = createServerAgentHost(core, {
    env,
    rpc,
    secondaryRpc: { ...rpc, endpoint: secondaryUrl } as unknown as RpcClient,
    fetcher,
    now: () => now,
    source: {
      snapshot: (m) => loadSquadron(rpc, m, { agentKeys: [issued.key.address] }),
      balances: async () => [
        { holder: "vault", vaultIndex: 0, owner: squad.vaultPda.toBase58(), asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "10000000000" },
        { holder: "vault", vaultIndex: 0, owner: squad.vaultPda.toBase58(), asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "2000000000000" },
      ],
      positions: async () => [],
    },
    coingecko: makeCoinGecko(() => now),
    swap: async (r) => ({
      vaultIndex: r.env.vaultIndex,
      instructions: [{
        programId: SystemProgram.programId.toBase58(),
        keys: [
          { pubkey: r.env.vault, isSigner: true, isWritable: true },
          { pubkey: human.address, isSigner: false, isWritable: true },
        ],
        dataB64: systemTransferData(1_000_000n).toString("base64"),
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
    }),
  });
  t.after(() => host.close());

  const pol = await signPolicy(msAddr, human, {
    version: 1,
    monthlySpendUsd: "10000",
    minRunwayMonths: 6,
    maxSingleAssetPct: 100,
    maxExecutionDiscountBps: 500,
    maxProviderSpreadBps: 500,
    maxPoolImpactBps: 500,
    hedgeBandPct: [],
    maxLeverage: "2",
    agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
  });
  await host.putPolicy(msAddr, pol, { principal: human.address });

  const r1 = await host.runNow(msAddr);
  assert.equal(r1.status, "proposed");
  assert.equal(r1.proposal?.index, "1");

  // Approve, execute, and close proposal #1 between Run 1 and Run 2.
  requireSuccess(approve(svm, squad, 1n, human.keypair));
  const execTx = await multisig.transactions.vaultTransactionExecute({
    connection: {
      getAccountInfo: async (pk: PublicKey) => {
        const a = svm.getAccount(pk);
        return a ? { data: Buffer.from(a.data), executable: a.executable, lamports: Number(a.lamports), owner: a.owner } : null;
      },
    } as never,
    blockhash: svm.latestBlockhash(),
    feePayer: human.keypair.publicKey,
    multisigPda: squad.multisigPda,
    transactionIndex: 1n,
    member: human.keypair.publicKey,
  });
  execTx.sign([human.keypair]);
  const execSlot = Number(svm.getClock().slot);
  assert.equal("err" in svm.sendTransaction(execTx), false);
  advance(svm);
  recordTx(execTx, execSlot);

  const closeIx = multisig.instructions.vaultTransactionAccountsClose({
    multisigPda: squad.multisigPda,
    transactionIndex: 1n,
    rentCollector: human.keypair.publicKey,
  });
  requireSuccess(sendV0(svm, human.keypair, [human.keypair], [closeIx], "close-exec-wired"));

  now += 60_000;
  const r2 = await host.runNow(msAddr);
  assert.equal(r2.status, "proposed");
  assert.equal(r2.proposal?.index, "2");
  assert.ok(seenEndpoints.has(primaryUrl) && seenEndpoints.has(secondaryUrl), "lookup must verify across both RPC endpoints");
});

test("FIX-QA03C7 point 1: AGENT_SQUADRONS validates canonical base58 public keys, rejects duplicates/malformed entries, serves none when empty or unset even with AGENT_KEY_SECRET, and prints count-only startup line", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-allowlist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sq1 = Keypair.generate().publicKey.toBase58();
  const sq2 = Keypair.generate().publicKey.toBase58();
  const sq3 = Keypair.generate().publicKey.toBase58();

  // 1. Validation at start-up (`loadConfig`): valid comma-separated list (with whitespace) succeeds; invalid keys, empty segments, and duplicates are rejected without echoing values.
  const cfgTwo = baseConfig({ AGENT_SQUADRONS: ` ${sq1} , ${sq2} ` });
  assert.deepEqual(cfgTwo.agentSquadrons, [sq1, sq2]);
  assert.deepEqual(baseConfig({ AGENT_SQUADRONS: "" }).agentSquadrons, []);
  assert.deepEqual(baseConfig({ AGENT_SQUADRONS: "   " }).agentSquadrons, []);
  assert.deepEqual(baseConfig().agentSquadrons, []);

  for (const bad of [
    "not-a-pubkey",
    `${sq1},${sq1}`,
    `${sq1},`,
    `,${sq1}`,
    `${sq1},,${sq2}`,
    ",",
    "0OIl".repeat(11),
    "1111111111111111111111111111111", // 31 bytes / invalid canonical length
  ]) {
    assert.throws(
      () => baseConfig({ AGENT_SQUADRONS: bad }),
      (error: unknown) =>
        error instanceof Error
        && error.message.includes("AGENT_SQUADRONS")
        && !error.message.includes(sq1),
      `expected AGENT_SQUADRONS=${bad} to be rejected without echoing addresses`,
    );
  }

  // 2. With AGENT_KEY_SECRET set and AGENT_SQUADRONS unset/empty, host is active for NONE and prints one line with count 0 (never any address or secret).
  const secretHex = randomBytes(32).toString("hex");
  const keysDir = join(dir, "keys");
  AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretHex, AGENT_KEYS_DIR: keysDir }).create(sq1);
  const unsetLines: string[] = [];
  const socketPath = join(dir, "unset.sock");
  let readMemberCalls = 0;
  const runtime = await startServer(baseConfig(), {
    socketPath,
    now: () => NOW,
    readMember: async () => { readMemberCalls++; return { key: sq3, initiate: true, vote: true, execute: true }; },
    agent: {
      env: { AGENT_KEY_SECRET: secretHex, AGENT_KEYS_DIR: keysDir },
      intervalMs: 600_000,
      log: (line) => unsetLines.push(line),
    },
  });
  t.after(() => runtime.close());

  assert.equal(runtime.agentHost.hasKeys, true);
  assert.deepEqual(runtime.agentHost.offeredSquadrons(), []);
  assert.equal(runtime.agentHost.isOffered(sq1), false);
  assert.equal(unsetLines.length, 1);
  assert.match(unsetLines[0]!, /\b0 squadrons\b/);
  assert.ok(!unsetLines[0]!.includes(sq1) && !unsetLines[0]!.includes(secretHex), "startup line must never print addresses or secrets");

  // Even though sq1 has a sealed key on disk, pollAll serves 0 squadrons and HTTP routes answer 404 AGENT_NOT_OFFERED.
  assert.deepEqual(await runtime.agentHost.pollAll(), { squadrons: 0, proposed: 0, advised: 0, errors: [] });
  const getAgentRes = await callSocket(socketPath, `/v1/squadrons/${sq1}/agent`);
  assert.equal(getAgentRes.status, 404);
  assert.equal(ApiErrorSchema.parse(getAgentRes.body).error.code, "AGENT_NOT_OFFERED");
  assert.equal(readMemberCalls, 0);

  // 3. With AGENT_SQUADRONS listing two squadrons, startup prints one line with count 2 and NEVER prints either address.
  const listedLines: string[] = [];
  const store = new Store(":memory:");
  t.after(() => store.close());
  const core = { config: cfgTwo, store, auth: new Auth(cfgTwo, store, async () => null, () => NOW), env: {} };
  const host = createServerAgentHost(core, {
    env: { AGENT_KEY_SECRET: secretHex, AGENT_KEYS_DIR: keysDir, AGENT_SQUADRONS: `${sq1},${sq2}` },
    log: (line) => listedLines.push(line),
  });
  t.after(() => host.close());
  assert.deepEqual(host.offeredSquadrons(), [sq1, sq2]);
  assert.equal(host.isOffered(sq1), true);
  assert.equal(host.isOffered(sq2), true);
  assert.equal(host.isOffered(sq3), false);
  assert.equal(listedLines.length, 1);
  assert.match(listedLines[0]!, /\b2 squadrons\b/);
  assert.ok(!listedLines[0]!.includes(sq1) && !listedLines[0]!.includes(sq2) && !listedLines[0]!.includes(secretHex));
});
/** Process-only key custody for the rehearsal. The production signing guard still checks every byte. */
function testCustody(address: Address, now: () => number) {
  const wallet = makeWallet();
  let key: AgentKeyInfo | null = null;
  let signatures = 0;
  const service: AgentKeyServiceLike = {
    get: ms => ms === address && key ? { ...key } : null,
    list: () => key ? [{ ...key }] : [],
    create(ms) {
      assert.equal(ms, address);
      if (key) throw new AgentKeyError("exists");
      key = { multisig: address, address: wallet.address, paused: false, origin: "generated", createdAt: now(), updatedAt: now() };
      return { key: { ...key }, addMember: addMemberAction(key.address) };
    },
    pause: ms => service.setPaused(ms, true),
    resume: ms => service.setPaused(ms, false),
    setPaused(ms, paused) {
      assert.equal(ms, address);
      assert.ok(key);
      key = { ...key, paused, updatedAt: now() };
      return { ...key };
    },
    signProposal(ms, prepared, intent, options) {
      assert.equal(ms, address);
      assert.equal(intent.multisig, address);
      assert.ok(key && !key.paused);
      return signProposalOnly(prepared, {
        address: wallet.address,
        async sign(message) {
          assert.ok(key && !key.paused);
          signatures++;
          return wallet.signBytes(message);
        },
      }, intent, options);
    },
  };
  return { service, signatures: () => signatures };
}

test("agent rehearsal verifies the issued role, signed policy, manual proposal, duty records and exact creation bytes", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "os-agent-rehearsal-"));
  const socketPath = join(dir, "api.sock");
  const issuer = "http://localhost";
  const svm = makeSvm();
  const human = makeWallet();
  const second = makeWallet();
  const stranger = makeWallet();
  const createKey = Keypair.generate();
  const humanMembers = [human, second].map(wallet => ({
    key: wallet.keypair.publicKey, permissions: multisig.types.Permissions.all(),
  }));
  const setup = { member: human.keypair, createKey, threshold: 2, timeLock: 60 };
  const squad = setupMultisig(svm, { ...setup, members: humanMembers });
  const account = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const local = makeFullSvmRpc(svm);
  const { rpc } = local;
  let now = NOW;
  // The mounted pause middleware also checks session expiry against the system clock.
  t.mock.timers.enable({ apis: ["Date"], now });
  const custody = testCustody(account, () => now);
  const api = `/v1/squadrons/${account}`;
  const agent = api + "/agent";
  const runPath = agent + "/runs";
  const briefingPath = agent + "/briefings";
  const keyFor = () => custody.service.get(account)?.address;
  const market = makeCoinGecko(() => now);
  const auditNotices: string[] = [];
  let offline = false;
  let outbound = 0;
  const runtime = await startServer(baseConfig({
    MCP_ISSUER: issuer, AGENT_SQUADRONS: account, RATE_LIMIT_MAX: "180",
  }), {
    socketPath, now: () => now,
    mcp: { env: {} },
    fetcher: async () => { outbound++; throw new Error("The local fixture has no network"); },
    readMember: async (ms, address) => {
      if (offline) throw new Error("simulated outage");
      if (ms !== account) return null;
      const snapshot = await loadSquadron(rpc, ms);
      return snapshot.members.find(m => m.key === address) ?? null;
    },
    agent: {
      env: { AGENT_SQUADRONS: account },
      intervalMs: 600_000,
      keys: custody.service,
      rpc: {
        ...rpc,
        async getAccount(...args) {
          if (offline) throw new Error("simulated outage");
          return rpc.getAccount(...args);
        },
      },
      now: () => now,
      auditRpc: rpc,
      source: {
        snapshot: ms => loadSquadron(rpc, ms, { agentKeys: keyFor() ? [keyFor()!] : [] }),
        balances: async () => thinBalances(vault),
        positions() { return assert.fail("retain venue evidence"); },
        positionsWithEvidence: async () => ({
          positions: [{
            venue: "jupiter", symbol: "SOL", side: "short", owner: vault, account: THIN_POOL, sizeBase: "1", notionalUsd: "150",
            entryPrice: "155", markPrice: "150", liquidationPrice: "250", leverage: "1.5", health: "0.85",
            collateralUsd: "100", unrealizedPnlUsd: "5", accruedFeesUsd: "2", equityUsd: "103", closeFeeUsd: "0.10",
          }],
          observedAt: now, sourceAt: now - 15_000,
        }),
      },
      coingecko: market, market, swap: swapPlanner, venues: [],
      proposals: async snap => (await loadProposals(rpc, snap.multisig, { limit: 50, minContextSlot: snap.slot }))
        .map(p => ({ index: p.index, status: p.status, stale: p.stale, creator: p.creator })),
      auditNotify: delivery => { auditNotices.push(delivery.index); return true; },
    },
  });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const requestJson = async (
    expected: number, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {},
  ) => {
    const res = await callSocket(socketPath, path, method, body, headers);
    assert.equal(res.status, expected, `${method} ${path} returned ${res.status}`);
    return res.body;
  };
  const login = async (who: ReturnType<typeof makeWallet>) => {
    const result = await requestJson(200, "/v1/session", "POST", who.siwsProof(now));
    return { authorization: `Bearer ${SessionResponseSchema.parse(result).token}` };
  };
  const owner = await login(human);
  const coSigner = await login(second);
  const outsider = await login(stranger);
  const status = async () => AgentStateViewSchema.parse(await requestJson(200, agent));
  const patch = async (fields: object) => AgentStateViewSchema.parse(await requestJson(200, agent, "PATCH", fields, owner));
  const detail = async (id: string) => AgentRunRecordSchema.parse(await requestJson(200, runPath + "/" + id, "GET", undefined, coSigner));
  const code = async (expected: number, path: string) => ApiErrorSchema.parse(await requestJson(expected, path)).error.code;
  assert.equal(runtime.agentHost, runtime.core.agentHost);
  assert.equal(runtime.mcp.issuer, issuer);
  const metadata = OAuthProtectedResourceMetadataSchema.parse(await requestJson(200, "/.well-known/oauth-protected-resource"));
  assert.equal(metadata.resource, issuer + "/mcp");
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.equal(OAuthAuthorizationServerMetadataSchema.parse(await requestJson(200, "/.well-known/oauth-authorization-server")).issuer, issuer);

  assert.equal(await code(404, `/v1/squadrons/${stranger.address}/agent`), "AGENT_NOT_OFFERED");
  assert.equal(await code(404, agent), "AGENT_NOT_FOUND");
  await requestJson(401, agent, "POST", {});
  await requestJson(403, agent, "POST", {}, outsider);
  const created = AgentCreatedSchema.parse(await requestJson(201, agent, "POST", { label: "Ops", duties: ["watch"] }, owner));
  const agentKey = created.agent.key;
  assert.deepEqual(created.addMember, { op: "addMember", newMember: { key: agentKey, initiate: true, vote: false, execute: false } });
  assert.equal((await status()).state, "notMember");
  await requestJson(409, agent, "POST", {}, owner);
  assert.equal((await status()).key, agentKey);

  // Model the separate, human-approved enrollment with a second deterministic LiteSVM account fixture.
  // No member vote, execution or transfer is issued by this service.
  const enrolled = makeSvm();
  const role = multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]);
  setupMultisig(enrolled, { ...setup, members: [...humanMembers, { key: new PublicKey(agentKey), permissions: role }] });
  svm.setAccount(squad.multisigPda, enrolled.getAccount(squad.multisigPda)!);
  svm.airdrop(new PublicKey(agentKey), 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const ready = await status();
  assert.equal(ready.state, "active");
  assert.equal(ready.mode, "rule");
  assert.equal(ready.provider, "none");
  assert.equal(ready.rentLamports, "1000000000");
  assert.equal(ready.policyApproval?.state, "noPolicy");
  assert.deepEqual(ready.duties, ["watch"]);

  await requestJson(409, agent, "PATCH", { runNow: true }, owner);
  const pol = await signPolicy(account, human);
  await requestJson(200, api + "/policy", "PUT", pol, owner);
  const pending = await status();
  assert.equal(pending.policyApproval?.state, "waitingForSignatures");
  assert.equal(pending.policySummary?.pendingRemainingSignatures, 1);
  await requestJson(404, api + "/policy");
  const waiting = await patch({ runNow: true });
  assert.ok(waiting.lastRunId);
  assert.equal((await detail(waiting.lastRunId)).status, "advised");
  assert.equal(custody.signatures(), 0);
  await requestJson(201, api + "/policy/signatures", "POST", {
    hash: pol.hash, signedBy: second.address, sig: second.signMessage(policySigningMessage(account, pol)),
  }, coSigner);
  assert.equal(PolicySchema.parse(await requestJson(200, api + "/policy")).hash, pol.hash);
  const active = await status();
  assert.equal(active.policyApproval?.state, "approved");
  assert.equal(active.policyApproval.validSignatures, 2);

  now += 1_000;
  assert.deepEqual((await patch({ duties: ["audit", "briefing"] })).duties, ["audit", "briefing"]);
  assert.deepEqual((await status()).duties, ["audit", "briefing"]);
  t.mock.timers.setTime(now);
  offline = true;
  assert.equal(await code(503, agent), "SQUADRON_UNAVAILABLE");
  assert.equal((await patch({ paused: true })).state, "paused");
  offline = false;
  assert.equal((await status()).state, "paused");
  await requestJson(409, agent, "PATCH", { runNow: true }, owner);
  await runtime.agentHost.pollAll();
  assert.equal(await runtime.agentHost.latestBriefing(account), null);
  assert.equal((await patch({ paused: false })).state, "active");
  assert.equal((await status()).state, "active");

  // A member can request one run even while automatic watch runs are disabled.
  now += 10_000;
  const receipt = await patch({ runNow: true });
  assert.equal(receipt.proposalsCreated, 1);
  assert.ok(receipt.lastRunId);
  const run = await detail(receipt.lastRunId);
  assert.equal(run.trigger, "runNow");
  assert.equal(run.at, receipt.lastRunAt);
  assert.equal(run.status, "proposed");
  assert.equal(run.proposal?.index, "1");
  assert.equal(run.policyHash, pol.hash);
  assert.equal(run.inputsHash, computeInputsHash(run.inputs));
  assert.ok(run.inputs.some(r => r.name.endsWith(".equityUsd") && r.value === "103" && r.observedAt === now - 15_000));
  assert.equal(run.chosen?.by, "rule");
  const plan = run.options.find(opt => opt.id === run.chosen?.id)!.plan;
  assert.equal(plan.memo, agentMemo(run.runId));
  assert.equal(custody.signatures(), 1);
  assert.equal(local.sent.length, 1);
  assert.equal(run.proposal?.sig, local.sent[0]!.sig);
  const sent = parseTransaction(Buffer.from(local.sent[0]!.txB64, "base64"));
  const ixs = sent.message.instructions.filter(ix => sent.message.staticKeys[ix.programIdIndex] === SQUADS_PROGRAM_ID);
  assert.deepEqual(ixs.map(ix => squadsInstructionName(ix.data)), ["vault_transaction_create", "proposal_create"]);
  const create = Buffer.from(ixs[0]!.data);
  const offset = 14 + create.readUInt32LE(10);
  assert.equal(create[offset], 1);
  assert.equal(create.subarray(offset + 5, offset + 5 + create.readUInt32LE(offset + 1)).toString(), agentMemo(run.runId));
  const [proposal] = await loadProposals(rpc, account, { limit: 50 });
  assert.ok(proposal);
  assert.equal(proposal.creator, agentKey);
  assert.equal(proposal.index, run.proposal.index);
  assert.equal(proposal.status, "active");
  assert.deepEqual(proposal.approved, []);
  assert.equal(runtime.agentHost.getRunForProposal(account, proposal.index)?.runId, run.runId);
  const info = await rpc.getAccount(proposal.pdas.transaction);
  assert.ok(info && info.owner === SQUADS_PROGRAM_ID);
  const stored = decodeTransactionAccount(Buffer.from(info.dataB64, "base64"));
  assert.equal(stored.kind, "vault");
  assert.equal(stored.multisig, account);
  assert.equal(stored.creator, agentKey);
  assert.equal(stored.index, 1n);
  assert.equal(stored.vaultIndex, plan.vaultIndex);
  const message = new TransactionMessage({
    payerKey: squad.vaultPda,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: plan.instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, "base64"),
      keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
    })),
  });
  const encoded = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({
    message, vaultPda: squad.vaultPda, addressLookupTableAccounts: [],
  });
  assert.deepEqual(Buffer.from(stored.payload), Buffer.from(encoded));
  assert.deepEqual(create.subarray(14, offset), Buffer.from(encoded));

  now += 10_000;
  await runtime.agentHost.pollAll();
  const runs = AgentRunRecordSchema.array().parse(await requestJson(200, runPath, "GET", undefined, owner));
  assert.equal(runs.filter(row => row.trigger === "schedule").length, 0);
  assert.equal(runs.filter(row => row.status === "proposed").length, 1);
  assert.ok(runs.some(row => row.inputs.some(value => value.name === "audit.verdict")));
  assert.deepEqual(auditNotices, ["1"]);
  const daily = BriefingSchema.parse(await requestJson(200, briefingPath + "/latest", "GET", undefined, coSigner));
  assert.equal(daily.nav.navUsd, "300103.00");
  assert.equal(daily.summary?.writer, "template");
  assert.ok(daily.agent.some(row => row.runId === run.runId && row.transactionIndex === "1" && row.status === "proposed"));
  assert.ok(daily.pending.some(row => row.transactionIndex === "1" && row.status === "active"));
  assert.deepEqual(await requestJson(200, briefingPath + "/" + daily.id, "GET", undefined, owner), daily);
  for (const path of [runPath, runPath + "/" + run.runId, briefingPath + "/latest"]) {
    await requestJson(401, path);
    await requestJson(403, path, "GET", undefined, outsider);
  }
  now += 10_000;
  const again = await patch({ runNow: true });
  assert.ok(again.lastRunId && again.lastRunId !== receipt.lastRunId);
  assert.equal((await detail(again.lastRunId)).status, "advised");
  assert.equal((await status()).proposalsCreated, 1);
  assert.equal(local.sent.length, 1);
  assert.equal(custody.signatures(), 1);
  assert.equal(outbound, 0);
});
