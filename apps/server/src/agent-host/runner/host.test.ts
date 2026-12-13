/**
 * Offline tests of `AgentHost` and `AgentHostStore` with real `AgentKeyService`, SQLite persistence,
 * and `@opensquadron/testkit` (LiteSVM + Squads v4).
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type {
  AccountInfo, Address, InnerPlan, MarketData, RpcClient, Sig, SignatureStatus, ValuedBalance,
} from "@opensquadron/contracts";
import { AgentRunRecordSchema, agentMemo } from "@opensquadron/contracts/agentic";
import runFixture from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import type { AgentPatch, Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import {
  DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  DEFAULT_LOOKUP_RUN_RPC_BUDGET,
  USDC_MINT,
  WRAPPED_SOL_MINT,
  createLookupRunBudget,
} from "@opensquadron/agent";
import type { ExecuteLookupCursor, SwapPlanRequest, TreasurySource } from "@opensquadron/agent";
import { AgentPermissionError } from "@opensquadron/agent/server";
import { policySigningMessage, preparePolicy, policyShapeProblems } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadSquadron } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, parseTransaction, proposalPda, squadsInstructionName, transactionPda } from "@opensquadron/txcheck";
import { advance, approve, createVaultTransaction, makeSvm, propose, requireSuccess, sendV0, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import { NotificationStore } from "../../notify/index.ts";
import { localRpc } from "../../watcher/test-rpc.ts";
import { historyRpc, retainedRows } from "./tests/history-rpc.ts";
import { vaultPda } from "@opensquadron/squads";
import { phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { makeChainCtx, makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { Auth } from "../../core/auth.ts";
import { encodeBase58 } from "../../core/base58.ts";
import { loadConfig } from "../../core/config.ts";
import { HttpError } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import type { CoreServices } from "../../core/app.ts";
import { AgentKeyService, ServerSecret } from "../keys/index.ts";
import {
  AGENT_NOT_OFFERED_CODE,
  AGENT_NOT_OFFERED_STATUS,
  AgentHostStore,
  DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW,
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW,
  createAgentTreasurySource,
  createConfiguredPerpsVenues,
  createAgentHost,
  createVerifiedExecuteSignatureLookup,
  verifyVaultExecuteTransaction,
} from "./index.ts";

const NOW = 1_765_000_000_000;
const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();
const THIN_MINT = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (3 * 31 + i * 7) % 256)).toBase58();
const THIN_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (5 * 31 + i * 7) % 256)).toBase58();

const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "agt02-host-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeWallet() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  return {
    keypair,
    address: keypair.publicKey.toBase58(),
    signMessage(message: string): Sig {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
  };
}

function makeCore(dbPath: string): { core: CoreServices; close: () => void } {
  const config = loadConfig({ PORT: "38011", RPC_URL: "http://127.0.0.1:9/", DATABASE_PATH: dbPath, SIWS_ORIGIN: "https://treasury.example" });
  const store = new Store(dbPath);
  const auth = new Auth(config, store, async () => null, () => NOW);
  return { core: { config, store, auth }, close: () => store.close() };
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
      const receipts = accounts.map((a, index) => ({
        address: addresses[index]!,
        slot: a?.slot ?? Number(svm.getClock().slot),
        dataHash: createHash("sha256").update(Buffer.from([a ? 1 : 0]))
          .update(Buffer.from(a?.dataB64 ?? "", "base64")).digest("hex"),
      }));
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

function extractMemo(txB64: string): string | null {
  const parsed = parseTransaction(Uint8Array.from(Buffer.from(txB64, "base64")));
  for (const ix of parsed.message.instructions) {
    if (parsed.message.staticKeys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const name = squadsInstructionName(ix.data);
    if (name === "vault_transaction_create" || name === "vault_transaction_create_from_buffer") {
      const buf = Buffer.from(ix.data);
      const msgLen = buf.readUInt32LE(10);
      const opt = 14 + msgLen;
      if (buf[opt] === 0) return null;
      const memoLen = buf.readUInt32LE(opt + 1);
      return buf.subarray(opt + 5, opt + 5 + memoLen).toString("utf8");
    }
  }
  return null;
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

test("AgentHostStore mechanically enforces append-only audit log and policy history via SQLite triggers", () => {
  const store = new Store(":memory:");
  try {
    const audit = new AgentHostStore(store.db);
    const ms = Keypair.generate().publicKey.toBase58();
    audit.appendAttempt({
      kind: "attempt",
      runId: "run-1",
      multisig: ms,
      breachKey: "singleAsset:SOL",
      optionId: "swap.singleasset.sol",
      transactionIndex: "1",
      policyHash: "a".repeat(64),
      inputsHash: "b".repeat(64),
      at: NOW,
    });
    assert.throws(
      () => store.db.prepare("UPDATE agent_audit_events SET breach_key = 'tampered' WHERE run_id = 'run-1'").run(),
      /append-only/,
    );
    assert.throws(
      () => store.db.prepare("DELETE FROM agent_audit_events WHERE run_id = 'run-1'").run(),
      /append-only/,
    );
  } finally {
    store.close();
  }
});

test("AgentHost with real AgentKeyService + SQLite + testkit creates one proposal across three runs and restarts", async () => {
  const root = tempDir("agt02-host-acc-");
  const dbPath = join(root, "opensquadron.sqlite");
  const keysDir = join(root, "keys");
  const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));

  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const multisigAddr = multisigPda.toBase58();
  const human1 = makeWallet();
  const human2 = makeWallet();

  // Create sealed agent key first, then create the on-chain multisig with that key as Initiate-only.
  const keys1 = new AgentKeyService({ dir: keysDir, secret });
  const { core: core1, close: close1 } = makeCore(dbPath);
  const svm = makeSvm();
  const rpcHarness = makeLocalRpc(svm);

  let now = NOW;
  const published: { type: string; multisig: string; index?: string; eventId: string }[] = [];

  const createSquadWithAgent = (agentAddress: Address, perms: multisig.types.Permission[]) => {
    const squad = setupMultisig(svm, {
      member: human1.keypair,
      createKey,
      threshold: 2,
      timeLock: 60,
      members: [
        { key: human1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: human2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(agentAddress), permissions: multisig.types.Permissions.fromPermissions(perms) },
      ],
    });
    svm.airdrop(new PublicKey(agentAddress), 1_000_000_000n);
    svm.airdrop(squad.vaultPda, 1_000_000_000n);
    return squad;
  };

  let squadVault = multisig.getVaultPda({ multisigPda, index: 0 })[0].toBase58();
  const makeSource = (agentAddr: Address): TreasurySource => ({
    snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agentAddr] }),
    balances: async () => thinBalances(squadVault),
    positions: async () => [],
  });

  // 1. Create agent key, deploy Initiate-only multisig on LiteSVM, store signed policy.
  const host1 = createAgentHost(core1, {
    allowedSquadrons: [multisigAddr],
    rpc: rpcHarness.rpc,
    keys: keys1,
    source: makeSource(Keypair.generate().publicKey.toBase58()),
    coingecko: makeCoinGecko(() => now),
    swap: swapPlanner,
    publishNotification: (e) => { published.push(e); return true; },
    now: () => now,
  });
  const created = await host1.createAgent(multisigAddr, { label: "Desk agent", duties: ["watch", "briefing"] });
  assert.deepEqual(created.addMember, {
    op: "addMember",
    newMember: { key: created.agent.key, initiate: true, vote: false, execute: false },
  });
  assert.equal(created.agent.state, "notMember");

  const squad = createSquadWithAgent(created.agent.key, [multisig.types.Permission.Initiate]);
  squadVault = squad.vaultPda.toBase58();

  // Recreate host with source wired to the created agent address.
  const hostActive = createAgentHost(core1, {
    allowedSquadrons: [multisigAddr],
    rpc: rpcHarness.rpc,
    keys: keys1,
    source: makeSource(created.agent.key),
    coingecko: makeCoinGecko(() => now),
    swap: swapPlanner,
    publishNotification: (e) => { published.push(e); return true; },
    now: () => now,
  });
  const pol = await signPolicy(multisigAddr, human1);
  await hostActive.putPolicy(multisigAddr, pol);
  const viewWaiting = await hostActive.getAgent(multisigAddr);
  assert.equal(viewWaiting?.state, "active");
  assert.equal(viewWaiting?.rentLamports, "1000000000");
  assert.equal(viewWaiting?.policyApproval?.state, "waitingForSignatures");
  if (viewWaiting?.policyApproval?.state === "waitingForSignatures") {
    assert.equal(viewWaiting.policyApproval.remainingSignatures, 1);
    assert.equal(viewWaiting.policyApproval.message, "waiting for 1 more signature");
  }

  // Before the second voting member signs, threshold 2 is not met: pollAll advises only and proposes nothing.
  const waitingPoll = await hostActive.pollAll();
  assert.deepEqual(waitingPoll, { squadrons: 1, proposed: 0, advised: 1, errors: [] });
  assert.equal(rpcHarness.sent.length, 0);

  // Second voting member signs the exact same policy hash; append-only table records it and threshold is met.
  const approval = await hostActive.addPolicySignature(multisigAddr, {
    hash: pol.hash,
    signedBy: human2.address,
    sig: human2.signMessage(policySigningMessage(multisigAddr, pol)),
  });
  assert.equal(approval.state, "approved");
  assert.equal(approval.validSignatures, 2);
  assert.equal(approval.remainingSignatures, 0);
  assert.throws(
    () => core1.store.db.prepare("UPDATE agent_policy_signatures SET sig = 'tampered' WHERE multisig = ?").run(multisigAddr),
    /append-only/,
  );
  assert.throws(
    () => core1.store.db.prepare("DELETE FROM agent_policy_signatures WHERE multisig = ?").run(multisigAddr),
    /append-only/,
  );
  const viewBefore = await hostActive.getAgent(multisigAddr);
  assert.equal(viewBefore?.state, "active");
  assert.equal(viewBefore?.policyApproval?.state, "approved");

  // Run 1 via pollAll (schedule) -> creates proposal #1.
  now += 10_000;
  const p1 = await hostActive.pollAll();
  assert.deepEqual(p1, { squadrons: 1, proposed: 1, advised: 0, errors: [] });
  assert.equal(rpcHarness.sent.length, 1);

  // Run 2 via watcher trigger -> deduped!
  now += 20_000;
  const r2 = await hostActive.handleWatcherEvent({ kind: "watcher.balance", multisig: multisigAddr, detail: "vault0" });
  assert.equal(r2?.status, "advised");
  assert.equal(rpcHarness.sent.length, 1);

  // Close SQLite and reopen everything (simulated server restart!).
  await hostActive.close();
  close1();

  const { core: core2, close: close2 } = makeCore(dbPath);
  try {
    const keys2 = new AgentKeyService({ dir: keysDir, secret });
    const host2 = createAgentHost(core2, {
      allowedSquadrons: [multisigAddr],
      rpc: rpcHarness.rpc,
      keys: keys2,
      source: makeSource(created.agent.key),
      coingecko: makeCoinGecko(() => now),
      swap: swapPlanner,
      publishNotification: (e) => { published.push(e); return true; },
      now: () => now,
    });
    now += 20_000;
    // Run 3 via runNow after restart -> still deduped!
    const r3 = await host2.runNow(multisigAddr);
    assert.equal(r3.status, "advised");
    assert.equal(rpcHarness.sent.length, 1);

    const runs = host2.listRuns(multisigAddr);
    assert.equal(runs.length, 4);
    const waitingRun = runs[3]!;
    assert.equal(waitingRun.status, "advised");
    assert.match(waitingRun.error ?? "", /waiting for 1 more signature/i);
    const firstRun = runs[2]!;
    AgentRunRecordSchema.parse(firstRun);
    assert.equal(firstRun.status, "proposed");
    assert.equal(firstRun.proposal?.index, "1");
    assert.equal(extractMemo(rpcHarness.sent[0]!.txB64), agentMemo(firstRun.runId));
    assert.equal(published.filter((n) => n.type === "agent.proposal").length, 1);

    // Pausing refuses runNow and skips pollAll.
    const pausedView = await host2.patchAgent(multisigAddr, { paused: true });
    assert.equal(pausedView.state, "paused");
    await assert.rejects(host2.runNow(multisigAddr), (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "AGENT_PAUSED");
    assert.deepEqual(await host2.pollAll(), { squadrons: 0, proposed: 0, advised: 0, errors: [] });
    await host2.close();
  } finally {
    close2();
  }
});

test("AgentHost refuses to start or run when on-chain key holds Vote or Execute and protects mid-run cut-off across SQLite restart", async () => {
  const root = tempDir("agt02-host-sec-");
  const dbPath = join(root, "sec.sqlite");
  const keysDir = join(root, "keys");
  const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));

  // Part A: overprivileged key (Vote + Execute) refused by verifySquadron, start, and runNow.
  {
    const { core, close } = makeCore(":memory:");
    try {
      const keys = new AgentKeyService({ dir: join(root, "keys-over"), secret });
      const createKey = Keypair.generate();
      const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
      const multisigAddr = multisigPda.toBase58();
      const issued = keys.create(multisigAddr);
      const human = makeWallet();
      const svm = makeSvm();
      const squad = setupMultisig(svm, {
        member: human.keypair,
        createKey,
        members: [
          { key: human.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.all() },
        ],
      });
      const rpcHarness = makeLocalRpc(svm);
      const host = createAgentHost(core, {
        allowedSquadrons: [multisigAddr],
        rpc: rpcHarness.rpc,
        keys,
        source: {
          snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
          balances: async () => thinBalances(squad.vaultPda.toBase58()),
          positions: async () => [],
        },
        coingecko: makeCoinGecko(() => NOW),
        swap: swapPlanner,
        now: () => NOW,
      });
      await host.putPolicy(multisigAddr, await signPolicy(multisigAddr, human));
      // Overprivileged key is never reported as active.
      assert.equal((await host.getAgent(multisigAddr))?.state, "notMember");
      await assert.rejects(host.verifySquadron(multisigAddr), (e: unknown) => e instanceof AgentPermissionError && e.code === "AGENT_OVERPRIVILEGED");
      await assert.rejects(host.start({ squadrons: [multisigAddr], intervalMs: 500 }), (e: unknown) => e instanceof AgentPermissionError && e.code === "AGENT_OVERPRIVILEGED");
      await assert.rejects(host.runNow(multisigAddr), (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "AGENT_OVERPRIVILEGED");
      assert.equal(rpcHarness.sent.length, 0);
    } finally {
      close();
    }
  }

  // Part B: mid-way cut-off after landing on chain -> reopen SQLite -> no second proposal!
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const multisigAddr = multisigPda.toBase58();
  const keys = new AgentKeyService({ dir: keysDir, secret });
  const issued = keys.create(multisigAddr);
  const human = makeWallet();
  const svm = makeSvm();
  const squad = setupMultisig(svm, {
    member: human.keypair,
    createKey,
    members: [
      { key: human.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
  const rpcHarness = makeLocalRpc(svm);
  const source: TreasurySource = {
    snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
    balances: async () => thinBalances(squad.vaultPda.toBase58()),
    positions: async () => [],
  };

  const { core: c1, close: closeC1 } = makeCore(dbPath);
  const hostCrash = createAgentHost(c1, {
    allowedSquadrons: [multisigAddr],
    rpc: rpcHarness.rpc,
    keys,
    source,
    coingecko: makeCoinGecko(() => NOW),
    swap: swapPlanner,
    now: () => NOW,
    hooks: {
      afterProposalSent() {
        throw new Error("Simulated abrupt stop after send");
      },
    },
  });
  await hostCrash.putPolicy(multisigAddr, await signPolicy(multisigAddr, human));
  await assert.rejects(hostCrash.runNow(multisigAddr), /Simulated abrupt stop/);
  assert.equal(rpcHarness.sent.length, 1);
  closeC1();

  // Reopen SQLite after simulated crash -> next run must NOT send a second proposal.
  const { core: c2, close: closeC2 } = makeCore(dbPath);
  try {
    const hostRecovered = createAgentHost(c2, {
      allowedSquadrons: [multisigAddr],
      rpc: rpcHarness.rpc,
      keys: new AgentKeyService({ dir: keysDir, secret }),
      source,
      coingecko: makeCoinGecko(() => NOW + 10_000),
      swap: swapPlanner,
      now: () => NOW + 10_000,
    });
    const r2 = await hostRecovered.runNow(multisigAddr);
    assert.equal(r2.status, "advised");
    assert.equal(rpcHarness.sent.length, 1);
  } finally {
    closeC2();
  }
});

test("AG-2: host putPolicy verifies signer Vote permission from two RPC endpoints and refuses Initiate-only or mismatch", async () => {
  const root = tempDir("agt02-host-ag2-");
  const { core, close } = makeCore(":memory:");
  try {
    const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));
    const keys = new AgentKeyService({ dir: join(root, "keys"), secret });
    const createKey = Keypair.generate();
    const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const multisigAddr = multisigPda.toBase58();
    const issued = keys.create(multisigAddr);
    const voter = makeWallet();
    const proposerBot = makeWallet(); // Initiate-only member, NOT this server's agent key
    const svm = makeSvm();
    setupMultisig(svm, {
      member: voter.keypair,
      createKey,
      members: [
        { key: voter.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: proposerBot.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    const base = makeLocalRpc(svm);
    let mismatch = false;
    const rpc = {
      ...base.rpc,
      async readVerified(addresses: Address[]) {
        const res = await base.rpc.readVerified(addresses);
        return mismatch ? { ...res, read: { ...res.read, match: false } } : res;
      },
    } as unknown as RpcClient;
    const host = createAgentHost(core, { allowedSquadrons: [multisigAddr], rpc, keys, now: () => NOW });

    // Policy signed by an Initiate-only member (not this server's key) is refused with 403 SIGNER_CANNOT_VOTE.
    const botPolicy = await signPolicy(multisigAddr, proposerBot, {
      version: 1,
      maxPoolImpactBps: 10000,
      maxExecutionDiscountBps: 10000,
      agent: { mayPropose: true, maxProposalsPerDay: 100, actions: ["swap", "hedge", "alert"] },
    });
    await assert.rejects(
      host.putPolicy(multisigAddr, botPolicy),
      (e: unknown) => e instanceof HttpError && e.status === 403 && e.code === "SIGNER_CANNOT_VOTE",
    );

    // Endpoint mismatch on readVerified refuses storing even a voter-signed policy.
    const voterPolicy = await signPolicy(multisigAddr, voter, { version: 1 });
    mismatch = true;
    await assert.rejects(
      host.putPolicy(multisigAddr, voterPolicy),
      (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === "ENDPOINT_MISMATCH",
    );

    // When both endpoints agree, the voting member's policy is stored.
    mismatch = false;
    const stored = await host.putPolicy(multisigAddr, voterPolicy);
    assert.equal(stored.version, 1);
  } finally {
    close();
  }
});

test("AG-7: members can still replace a policy after an attempt to store MAX_SAFE_INTEGER or skip versions", async () => {
  const store = new Store(":memory:");
  try {
    const audit = new AgentHostStore(store.db);
    const ms = Keypair.generate().publicKey.toBase58();
    const signer = makeWallet();

    // Exact f-policy-version-lock scenario: MAX_SAFE_INTEGER is refused by shape check and by store.putPolicy.
    const top = await signPolicy(ms, signer, {
      version: Number.MAX_SAFE_INTEGER,
      agent: { mayPropose: true, maxProposalsPerDay: 100, actions: ["swap", "hedge", "alert"] },
    });
    assert.ok(policyShapeProblems(top).length > 0, "MAX_SAFE_INTEGER version must fail shape check");
    assert.throws(() => audit.putPolicy(ms, top, 1), /VERSION_OUT_OF_RANGE/);

    // First stored policy must start at version 1; skipping versions is refused so v2 stopping policy succeeds.
    const v1 = await signPolicy(ms, signer, { version: 1 });
    audit.putPolicy(ms, v1, 1);
    const jump = await signPolicy(ms, signer, { version: 999_999 });
    assert.throws(() => audit.putPolicy(ms, jump, 2), /VERSION_NOT_CONSECUTIVE/);

    const stopPolicy = await signPolicy(ms, signer, {
      version: 2,
      agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
    });
    const stored = audit.putPolicy(ms, stopPolicy, 3);
    assert.equal(stored.version, 2);
    assert.equal(stored.agent.mayPropose, false);
  } finally {
    store.close();
  }
});

test("AG-10: members can still replace a policy past 1_000_000 and one member is bounded per UTC day without blocking other members", async () => {
  const store = new Store(":memory:");
  try {
    const audit = new AgentHostStore(store.db);
    const ms = Keypair.generate().publicKey.toBase58();
    const memberA = makeWallet();
    const memberB = makeWallet();

    // Part A (adapted from ag10-version-cap.test.ts): version 1_000_000 does NOT freeze the policy.
    const atOldCap = await signPolicy(ms, memberA, {
      version: 1_000_000,
      agent: { mayPropose: true, maxProposalsPerDay: 100, actions: ["swap", "hedge", "alert"] },
    });
    store.db.prepare(
      "INSERT INTO agent_policies(multisig, version, hash, policy_json, stored_at) VALUES (?, ?, ?, ?, ?)",
    ).run(ms, 1_000_000, atOldCap.hash, JSON.stringify(atOldCap), NOW - 86_400_000);
    assert.equal(audit.getPolicy(ms)?.version, 1_000_000);

    const stopAfterOldCap = await signPolicy(ms, memberB, {
      version: 1_000_001,
      agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
    });
    assert.deepEqual(policyShapeProblems(stopAfterOldCap), [], "version 1_000_001 must not be refused by shape");
    const saved = audit.putPolicy(ms, stopAfterOldCap, NOW - 86_400_000 + 1000);
    assert.equal(saved.version, 1_000_001);
    assert.equal(saved.agent.mayPropose, false);

    // Part B: one member is bounded to DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY (20) writes per UTC day.
    const ms2 = Keypair.generate().publicKey.toBase58();
    assert.equal(audit.maxPolicyWritesPerMemberPerDay, DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY);
    for (let v = 1; v <= DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY; v++) {
      const p = await signPolicy(ms2, memberA, { version: v });
      audit.putPolicy(ms2, p, NOW + v * 1_000);
    }
    const overLimit = await signPolicy(ms2, memberA, { version: DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY + 1 });
    assert.throws(
      () => audit.putPolicy(ms2, overLimit, NOW + 60_000),
      /POLICY_DAILY_WRITE_LIMIT/,
    );

    // Part C: another member of the same squadron can still store a stopping policy on the same UTC day!
    const stopByMemberB = await signPolicy(ms2, memberB, {
      version: DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY + 1,
      agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
    });
    const storedStop = audit.putPolicy(ms2, stopByMemberB, NOW + 61_000);
    assert.equal(storedStop.version, DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY + 1);
    assert.equal(storedStop.agent.mayPropose, false);

    // Part D: on the next UTC day, memberA's daily write budget resets cleanly.
    const nextDay = await signPolicy(ms2, memberA, { version: DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY + 2 });
    const storedNextDay = audit.putPolicy(ms2, nextDay, NOW + 86_400_000);
    assert.equal(storedNextDay.version, DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY + 2);
  } finally {
    store.close();
  }
});

test("AgentHost wires proposal auditor without key or policy and publishes one audit.verdict notification with body", async () => {
  const { core, close } = makeCore(":memory:");
  try {
    const svm = makeSvm();
    const human = makeWallet();
    const squad = setupMultisig(svm, { member: human.keypair });
    const multisigAddr = squad.multisigPda.toBase58();
    svm.airdrop(squad.vaultPda, 10_000_000_000n);
    createVaultTransaction(svm, squad, [new TransactionInstruction({
      programId: SystemProgram.programId,
      data: systemTransferData(100_000_000n),
      keys: [
        { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      ],
    })]);
    requireSuccess(propose(svm, squad));

    const notifyStore = new NotificationStore(core.store.db);
    notifyStore.register(human.address, {
      multisig: multisigAddr,
      channel: "telegram",
      target: "424242",
      events: ["audit.verdict"],
    });
    const baseSvmRpc = localRpc(svm);
    const svmRpc = {
      ...baseSvmRpc,
      async getProgramAccounts(programId: Address, filters: readonly ({ memcmp: { offset: number; bytesB58: string } } | { dataSize: number })[]) {
        const sl = accountFilters("SpendingLimit")[0]!;
        const first = filters[0];
        if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) return [];
        return baseSvmRpc.getProgramAccounts(programId, [...filters]);
      },
    };

    // No keys, no policy!
    const host = createAgentHost(core, {
      allowedSquadrons: [multisigAddr],
      rpc: svmRpc as unknown as RpcClient,
      keys: null,
      auditNotificationStore: notifyStore,
      webOrigin: "https://treasury.example",
      now: () => NOW,
    });

    const record = await host.handleWatcherEvent({ kind: "watcher.proposal", multisig: multisigAddr, detail: "proposal:1" });
    assert.ok(record !== null);
    assert.equal(record.status, "advised");

    const pending = notifyStore.pending(NOW, 10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.payload.type, "audit.verdict");
    assert.match(pending[0]!.payload.body, /^Review — Proposal #1\nFirst payment to a new recipient\.$/);

    // Schedule scan is deduplicated via the shared append-only store.
    const scan2 = await host.auditSquadron(multisigAddr, "schedule");
    assert.equal(scan2?.audited.length, 0);
    assert.equal(notifyStore.pending(NOW, 10).length, 1);
    await host.close();
  } finally {
    close();
  }
});

test("AG-16: one dishonest member on threshold > 1 cannot displace active quorum policy, fire fake breach alerts, or abort co-signing", async () => {
  const root = tempDir("agt02-host-ag16-");
  const { core, close } = makeCore(":memory:");
  try {
    const svm = makeSvm();
    const alice = makeWallet();
    const bob = makeWallet();
    const mallory = makeWallet();
    const createKey = Keypair.generate();
    const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const msAddr = msPda.toBase58();

    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 7)) });
    const issued = keys.create(msAddr);
    const squad = setupMultisig(svm, {
      member: alice.keypair,
      createKey,
      threshold: 2,
      timeLock: 0,
      members: [
        { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: bob.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: mallory.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
    svm.airdrop(squad.vaultPda, 1_000_000_000n);
    const vault0 = squad.vaultPda.toBase58();
    const rpcHarness = makeLocalRpc(svm);

    let now = NOW;
    let usdcRaw = "120000000000"; // 12 months runway (healthy under v1 minRunwayMonths: 6)
    const alerts: { type: string; multisig: string; body?: string }[] = [];
    const host = createAgentHost(core, {
      allowedSquadrons: [msAddr],
      rpc: rpcHarness.rpc,
      keys,
      now: () => now,
      pendingPolicyTtlMs: 3_600_000,
      publishNotification: (n) => { alerts.push(n); return true; },
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
        balances: async () => [
          { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: usdcRaw },
          { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "100000000000" },
        ],
        positions: async () => [],
      },
      coingecko: makeCoinGecko(() => now),
      swap: swapPlanner,
    });

    // 1. Alice + Bob approve Policy v1 (minRunwayMonths: 6, healthy treasury, alert enabled).
    const v1 = await signPolicy(msAddr, alice, {
      version: 1,
      minRunwayMonths: 6,
      maxSingleAssetPct: 100,
      agent: { mayPropose: false, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v1, { principal: alice.address });
    assert.equal(host.getActivePolicy(msAddr), null);
    assert.equal(host.getPendingPolicy(msAddr)?.hash, v1.hash);
    const a1 = await host.addPolicySignature(
      msAddr,
      { hash: v1.hash, signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v1)) },
      { principal: bob.address },
    );
    assert.equal(a1.state, "approved");
    assert.equal(host.getActivePolicy(msAddr)?.hash, v1.hash);
    assert.equal(host.getPendingPolicy(msAddr), null);

    // 2. Mallory writes unapproved Policy v2 with minRunwayMonths: 120 and restrictive allowedPrograms (1 sig only).
    const v2Mallory = await signPolicy(msAddr, mallory, {
      version: 2,
      minRunwayMonths: 120,
      maxSingleAssetPct: 100,
      allowedPrograms: [Keypair.generate().publicKey.toBase58()],
      agent: { mayPropose: false, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v2Mallory, { principal: mallory.address });

    // Active policy MUST stay v1; pending holds Mallory's v2.
    assert.equal(host.getActivePolicy(msAddr)?.hash, v1.hash);
    assert.equal(host.getPolicy(msAddr)?.hash, v1.hash);
    assert.equal(host.getPendingPolicy(msAddr)?.hash, v2Mallory.hash);

    // Auditor uses ONLY the active quorum-approved policy (v1), never Mallory's pending v2, and its alert reports both!
    createVaultTransaction(svm, squad, [new TransactionInstruction({
      programId: SystemProgram.programId,
      data: systemTransferData(1_000_000n),
      keys: [
        { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
        { pubkey: alice.keypair.publicKey, isSigner: false, isWritable: true },
      ],
    })]);
    requireSuccess(propose(svm, squad));
    const baseAuditRpc = localRpc(svm);
    const hostWithAudit = createAgentHost(core, {
      allowedSquadrons: [msAddr],
      rpc: rpcHarness.rpc,
      auditRpc: {
        ...baseAuditRpc,
        async getProgramAccounts(programId: Address, filters: readonly ({ memcmp: { offset: number; bytesB58: string } } | { dataSize: number })[]) {
          const sl = accountFilters("SpendingLimit")[0]!;
          const first = filters[0];
          if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) return [];
          return baseAuditRpc.getProgramAccounts(programId, [...filters]);
        },
      } as unknown as RpcClient,
      keys,
      store: host.store,
      now: () => now,
      webOrigin: "https://treasury.example",
      publishNotification: (n) => { alerts.push(n); return true; },
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
        balances: async () => [
          { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: usdcRaw },
          { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "100000000000" },
        ],
        positions: async () => [],
      },
      coingecko: makeCoinGecko(() => now),
    });
    const auditRes = await hostWithAudit.auditSquadron(msAddr, "schedule");
    assert.equal(auditRes?.audited.length, 1);
    assert.equal(auditRes?.audited[0]!.record.policyHash, v1.hash, "auditor must evaluate active policy v1, not pending v2");
    assert.ok(
      !auditRes?.audited[0]!.record.evaluations.some((e) => e.rule === "allowedPrograms" && e.state === "breach"),
      "auditor must not enforce Mallory's unapproved pending allowedPrograms",
    );
    const auditAlert = alerts.find((a) => a.type === "audit.verdict");
    assert.ok(auditAlert, "auditor should emit an audit.verdict notification");
    assert.match(auditAlert!.body ?? "", /Active policy: v1\./);
    assert.match(auditAlert!.body ?? "", /Pending policy: v2 \(waiting for 1 more signature\)\./);
    await hostWithAudit.close();

    // Agent state reports BOTH active version (v1) and pending version (v2, needing 1 signature).
    const viewWithPending = await host.getAgent(msAddr);
    assert.equal(viewWithPending?.policyApproval?.state, "approved");
    if (viewWithPending?.policyApproval?.state === "approved") {
      assert.equal(viewWithPending.policyApproval.version, 1);
    }
    assert.equal(viewWithPending?.pendingPolicyApproval?.state, "waitingForSignatures");
    assert.equal(viewWithPending?.pendingPolicyApproval?.version, 2);
    assert.equal(viewWithPending?.pendingPolicyApproval?.remainingSignatures, 1);
    assert.deepEqual(viewWithPending?.policySummary, {
      activeVersion: 1,
      activePolicyHash: v1.hash,
      pendingVersion: 2,
      pendingPolicyHash: v2Mallory.hash,
      pendingRemainingSignatures: 1,
      pendingValidSignatures: 1,
      pendingThreshold: 2,
      pendingMessage: "waiting for 1 more signature",
    });

    // Running now evaluates ACTIVE v1 (healthy) -> ZERO policy.breach alerts!
    now += 5_000;
    const healthyRun = await host.runNow(msAddr);
    assert.equal(healthyRun.policyHash, v1.hash);
    assert.equal(alerts.filter((a) => a.type === "policy.breach").length, 0, "unapproved 1-of-2 policy fired policy.breach alerts");

    // When a REAL breach happens under ACTIVE v1, the breach alert reports BOTH active v1 and pending v2!
    usdcRaw = "30000000000"; // 3 months runway < v1's 6 months
    now += 5_000;
    await host.runNow(msAddr);
    const breachAlerts = alerts.filter((a) => a.type === "policy.breach");
    assert.equal(breachAlerts.length, 1);
    assert.match(breachAlerts[0]!.body ?? "", /Active policy: v1\./);
    assert.match(breachAlerts[0]!.body ?? "", /Pending policy: v2 \(waiting for 1 more signature\)\./);
    usdcRaw = "120000000000";

    // 3. Alice + Bob immediately defeat Mallory's 1-sig squat by submitting co-signed v2 (2 sigs > 1 sig).
    const v2Honest = await signPolicy(msAddr, alice, {
      version: 2,
      minRunwayMonths: 6,
      maxSingleAssetPct: 100,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    const bobSigV2 = bob.signMessage(policySigningMessage(msAddr, v2Honest));
    await host.putPolicy(
      msAddr,
      { ...v2Honest, coSignatures: [{ signedBy: bob.address, sig: bobSigV2 }] },
      { principal: alice.address },
    );
    assert.equal(host.getActivePolicy(msAddr)?.hash, v2Honest.hash);
    assert.equal(host.getPendingPolicy(msAddr), null);

    // 4. Alice starts pending v3; Mallory CANNOT preempt it with v3 (PENDING_POLICY_LOCKED) or v4 (VERSION_NOT_CONSECUTIVE).
    const v3Alice = await signPolicy(msAddr, alice, {
      version: 3,
      minRunwayMonths: 6,
      maxSingleAssetPct: 100,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v3Alice, { principal: alice.address });

    const v3Mallory = await signPolicy(msAddr, mallory, {
      version: 3,
      minRunwayMonths: 120,
      maxSingleAssetPct: 100,
      agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] },
    });
    await assert.rejects(
      host.putPolicy(msAddr, v3Mallory, { principal: mallory.address }),
      (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "PENDING_POLICY_LOCKED",
    );

    const v4Mallory = await signPolicy(msAddr, mallory, { version: 4, minRunwayMonths: 120 });
    await assert.rejects(
      host.putPolicy(msAddr, v4Mallory, { principal: mallory.address }),
      (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "VERSION_NOT_CONSECUTIVE",
    );

    // Author Alice MAY revise her own un-cosigned v3 draft before Bob signs.
    const v3AliceRevised = await signPolicy(msAddr, alice, {
      version: 3,
      minRunwayMonths: 8,
      maxSingleAssetPct: 100,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v3AliceRevised, { principal: alice.address });
    assert.equal(host.getPendingPolicy(msAddr)?.hash, v3AliceRevised.hash);

    // Bob's co-signature for Alice's v3 succeeds and promotes v3 to Active!
    const a3 = await host.addPolicySignature(
      msAddr,
      { hash: v3AliceRevised.hash, signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v3AliceRevised)) },
      { principal: bob.address },
    );
    assert.equal(a3.state, "approved");
    assert.equal(host.getActivePolicy(msAddr)?.hash, v3AliceRevised.hash);
    assert.equal(host.getPendingPolicy(msAddr), null);

    // 5. Expiry allows replacing an abandoned pending proposal.
    const v4Squat = await signPolicy(msAddr, mallory, { version: 4, minRunwayMonths: 120 });
    await host.putPolicy(msAddr, v4Squat, { principal: mallory.address });
    now += 3_600_000;
    assert.equal(host.getPendingPolicy(msAddr), null);
    const v4Alice = await signPolicy(msAddr, alice, { version: 4, minRunwayMonths: 6 });
    await host.putPolicy(msAddr, v4Alice, { principal: alice.address });
    const a4 = await host.addPolicySignature(
      msAddr,
      { hash: v4Alice.hash, signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v4Alice)) },
      { principal: bob.address },
    );
    assert.equal(a4.state, "approved");

    // 6. Active append-only tables keep all 4 active policies; pending tables are pruned to 0 rows.
    const activeCount = core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_policies WHERE multisig = ?").get(msAddr)?.n;
    const activeSigCount = core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_policy_signatures WHERE multisig = ?").get(msAddr)?.n;
    const pendingCount = core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policies WHERE multisig = ?").get(msAddr)?.n;
    const pendingSigCount = core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policy_signatures WHERE multisig = ?").get(msAddr)?.n;
    assert.equal(activeCount, 4);
    assert.equal(activeSigCount, 4);
    assert.equal(pendingCount, 0);
    assert.equal(pendingSigCount, 0);
    await host.close();
  } finally {
    close();
  }
});

test("AG-11: two-endpoint verified executeSignature unblocks fast approve+execute+close while refusing cancel+close, reject+close, slot mismatch, and single endpoint", async () => {
  const root = tempDir("agt02-host-ag11-");
  const primaryUrl = "https://rpc-a.test";
  const secondaryUrl = "https://rpc-b.test";

  async function runScenario(mode: "execute" | "cancel" | "reject" | "slot-mismatch" | "failed-exec" | "single-endpoint") {
    const { core, close } = makeCore(":memory:");
    try {
      const svm = makeSvm();
      const human = makeWallet();
      const createKey = Keypair.generate();
      const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
      const msAddr = msPda.toBase58();
      const keys = new AgentKeyService({
        dir: join(root, `keys-${mode}`),
        secret: ServerSecret.fromBytes(Buffer.alloc(32, 9)),
      });
      const issued = keys.create(msAddr);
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
      const vault0 = squad.vaultPda.toBase58();

      const txLog = new Map<Sig, { slot: number; bytesB64: string; err: unknown; accounts: Set<Address> }>();
      const statuses = new Map<Sig, SignatureStatus>();
      const readAccount = (address: Address): AccountInfo | null => {
        const a = svm.getAccount(new PublicKey(address));
        return a
          ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, dataB64: a.data.toString("base64"), slot: Number(svm.getClock().slot) }
          : null;
      };
      const recordTx = (tx: VersionedTransaction, slot: number, err: unknown = null) => {
        const sig = encodeBase58(tx.signatures[0]!);
        const bytes = tx.serialize();
        const parsed = parseTransaction(bytes);
        txLog.set(sig, {
          slot,
          bytesB64: Buffer.from(bytes).toString("base64"),
          err,
          accounts: new Set(parsed.message.staticKeys),
        });
        statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: err ? String(err) : null });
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
          return recordTx(tx, slot, null);
        },
        async getSignatureStatuses(sigs: Sig[]) { return sigs.map((s) => statuses.get(s) ?? null); },
      } as unknown as RpcClient;
      const secondaryRpc = {
        ...rpc,
        endpoint: secondaryUrl,
      } as unknown as RpcClient;

      const fetcher: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
        if (body.method === "getSignaturesForAddress") {
          const addr = body.params[0] as Address;
          const items = [...txLog.entries()]
            .filter(([, entry]) => entry.accounts.has(addr))
            .reverse()
            .map(([signature, entry]) => ({
              signature,
              slot: entry.slot,
              err: entry.err,
              confirmationStatus: "confirmed",
            }));
          return Response.json({ jsonrpc: "2.0", id: 1, result: items });
        }
        if (body.method === "getTransaction") {
          const sig = body.params[0] as Sig;
          const entry = txLog.get(sig);
          if (!entry) return Response.json({ jsonrpc: "2.0", id: 1, result: null });
          const slot = mode === "slot-mismatch" && url.startsWith(secondaryUrl) ? entry.slot + 1 : entry.slot;
          const err = mode === "failed-exec" ? { InstructionError: [0, "Custom"] } : entry.err;
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { slot, meta: { err }, transaction: [entry.bytesB64, "base64"] },
          });
        }
        throw new Error(`Unexpected RPC method: ${body.method}`);
      };

      const executeSignature = createVerifiedExecuteSignatureLookup({
        primaryRpcUrl: primaryUrl,
        secondaryRpcUrl: mode === "single-endpoint" ? primaryUrl : secondaryUrl,
        rpc,
        fetcher,
      });

      let now = NOW;
      const host = createAgentHost(core, {
        allowedSquadrons: [msAddr],
        rpc,
        secondaryRpc,
        executeSignature,
        keys,
        now: () => now,
        source: {
          snapshot: (m) => loadSquadron(rpc, m, { agentKeys: [issued.key.address] }),
          balances: async () => [
            { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "10000000000" },
            { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "2000000000000" },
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

      // Run 1 proposes Tranche 1 at index 1.
      const r1 = await host.runNow(msAddr);
      assert.equal(r1.status, "proposed");
      assert.equal(r1.proposal?.index, "1");

      // Between Run 1 and Run 2: perform on-chain lifecycle + close!
      if (mode === "execute" || mode === "slot-mismatch" || mode === "failed-exec" || mode === "single-endpoint") {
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
        const execRes = svm.sendTransaction(execTx);
        assert.equal("err" in execRes, false, `execute failed: ${execRes.toString()}`);
        advance(svm);
        recordTx(execTx, execSlot, null);
      } else if (mode === "cancel") {
        requireSuccess(approve(svm, squad, 1n, human.keypair));
        const cancelIx = multisig.instructions.proposalCancelV2({
          multisigPda: squad.multisigPda,
          transactionIndex: 1n,
          member: human.keypair.publicKey,
        });
        const cancelSlot = Number(svm.getClock().slot);
        const cancelTx = new VersionedTransaction(
          new TransactionMessage({
            payerKey: human.keypair.publicKey,
            recentBlockhash: svm.latestBlockhash(),
            instructions: [cancelIx],
          }).compileToV0Message(),
        );
        cancelTx.sign([human.keypair]);
        const cancelRes = svm.sendTransaction(cancelTx);
        assert.equal("err" in cancelRes, false, `cancel failed: ${cancelRes.toString()}`);
        advance(svm);
        recordTx(cancelTx, cancelSlot, null);
      } else {
        const rejectIx = multisig.instructions.proposalReject({
          multisigPda: squad.multisigPda,
          transactionIndex: 1n,
          member: human.keypair.publicKey,
        });
        const rejectSlot = Number(svm.getClock().slot);
        const rejectTx = new VersionedTransaction(
          new TransactionMessage({
            payerKey: human.keypair.publicKey,
            recentBlockhash: svm.latestBlockhash(),
            instructions: [rejectIx],
          }).compileToV0Message(),
        );
        rejectTx.sign([human.keypair]);
        const rejectRes = svm.sendTransaction(rejectTx);
        assert.equal("err" in rejectRes, false, `reject failed: ${rejectRes.toString()}`);
        advance(svm);
        recordTx(rejectTx, rejectSlot, null);
      }

      const closeIx = multisig.instructions.vaultTransactionAccountsClose({
        multisigPda: squad.multisigPda,
        transactionIndex: 1n,
        rentCollector: human.keypair.publicKey,
      });
      requireSuccess(sendV0(svm, human.keypair, [human.keypair], [closeIx], `close-${mode}`));

      // Confirm lookup result directly and run Run 2!
      const foundSig = await executeSignature(msAddr, "1");
      now += 60_000;
      const r2 = await host.runNow(msAddr);
      await host.close();
      return { foundSig, r2 };
    } finally {
      close();
    }
  }

  // Case A (approve + execute + close between two runs) -> verified execute signature unblocks Tranche 2!
  const execCase = await runScenario("execute");
  assert.ok(execCase.foundSig !== null, "two-endpoint lookup must return verified vault_transaction_execute signature");
  assert.equal(execCase.r2.status, "proposed", "tranche 2 must be proposed after approve+execute+close between runs");
  assert.equal(execCase.r2.proposal?.index, "2");

  // Cancel + close, reject + close, slot mismatch, failed execute, and single-endpoint all fail closed (null, advised)!
  for (const blockedMode of ["cancel", "reject", "slot-mismatch", "failed-exec", "single-endpoint"] as const) {
    const res = await runScenario(blockedMode);
    assert.equal(res.foundSig, null, `mode=${blockedMode} must return null executeSignature`);
    assert.equal(res.r2.status, "advised", `mode=${blockedMode} must keep breach blocked`);
  }

  // Pure ALT check: verifyVaultExecuteTransaction resolves lookup tables and rejects missing/wrong tables.
  const msAlt = Keypair.generate().publicKey.toBase58();
  const payer = Keypair.generate();
  const tableAddr = Keypair.generate().publicKey.toBase58();
  const expectedProp = proposalPda(msAlt, 7n);
  const expectedTx = transactionPda(msAlt, 7n);
  const v0AltMsg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [
      new TransactionInstruction({
        programId: new PublicKey(SQUADS_PROGRAM_ID),
        data: Buffer.from("c208a15799a419ab", "hex"), // vault_transaction_execute
        keys: [
          { pubkey: new PublicKey(msAlt), isSigner: false, isWritable: false },
          { pubkey: new PublicKey(expectedProp), isSigner: false, isWritable: true },
          { pubkey: new PublicKey(expectedTx), isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ],
      }),
    ],
  }).compileToV0Message([
    new AddressLookupTableAccount({
      key: new PublicKey(tableAddr),
      state: {
        deactivationSlot: 0xffffffffffffffffn,
        lastExtendedSlot: 1,
        lastExtendedSlotStartIndex: 0,
        authority: payer.publicKey,
        addresses: [new PublicKey(expectedTx)],
      },
    }),
  ]);
  const v0AltTx = new VersionedTransaction(v0AltMsg);
  v0AltTx.sign([payer]);
  const parsedAlt = parseTransaction(v0AltTx.serialize());
  assert.equal(verifyVaultExecuteTransaction(parsedAlt, msAlt, "7", {}), false, "missing ALT must fail closed");
  assert.equal(
    verifyVaultExecuteTransaction(parsedAlt, msAlt, "7", { [tableAddr]: [expectedTx] }),
    true,
    "verified ALT matching transactionPda must succeed",
  );
  assert.equal(
    verifyVaultExecuteTransaction(parsedAlt, msAlt, "8", { [tableAddr]: [expectedTx] }),
    false,
    "wrong transaction index must fail closed",
  );
});

/** Rewrites Squads v4 Multisig.threshold (u16 at offset 8+32+32) as an executed config change would. */
function setMultisigThreshold(svm: Svm, msPda: PublicKey, threshold: number): void {
  const acc = svm.getAccount(msPda);
  assert.ok(acc, "multisig account must exist");
  const data = Buffer.from(acc.data);
  data.writeUInt16LE(threshold, 72);
  svm.setAccount(msPda, { ...acc, data });
}

test("AG-18: runner, auditor and alerts use ONLY an explicitly promoted active policy; threshold changes never auto-promote pending; pruning never erases active or proposal-referenced policies", async () => {
  const root = tempDir("agt02-host-ag18-");
  const { core, close } = makeCore(":memory:");
  try {
    const svm = makeSvm();
    const alice = makeWallet();
    const bob = makeWallet();
    const carol = makeWallet();
    const createKey = Keypair.generate();
    const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const msAddr = msPda.toBase58();

    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 11)) });
    const issued = keys.create(msAddr);
    const squad = setupMultisig(svm, {
      member: alice.keypair,
      createKey,
      threshold: 3,
      timeLock: 60,
      members: [
        { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: bob.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: carol.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
    svm.airdrop(squad.vaultPda, 1_000_000_000n);
    const vault0 = squad.vaultPda.toBase58();
    const rpcHarness = makeLocalRpc(svm);

    let now = NOW;
    const alerts: { type: string; multisig: string; body?: string }[] = [];
    const baseAuditRpc = localRpc(svm);
    const host = createAgentHost(core, {
      allowedSquadrons: [msAddr],
      rpc: rpcHarness.rpc,
      auditRpc: {
        ...baseAuditRpc,
        async getProgramAccounts(programId: Address, filters: readonly ({ memcmp: { offset: number; bytesB58: string } } | { dataSize: number })[]) {
          const sl = accountFilters("SpendingLimit")[0]!;
          const first = filters[0];
          if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) return [];
          return baseAuditRpc.getProgramAccounts(programId, [...filters]);
        },
      } as unknown as RpcClient,
      keys,
      now: () => now,
      webOrigin: "https://treasury.example",
      pendingPolicyTtlMs: 3_600_000,
      publishNotification: (n) => { alerts.push(n); return true; },
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
        balances: async () => thinBalances(vault0),
        positions: async () => [],
      },
      coingecko: makeCoinGecko(() => now),
      swap: swapPlanner,
    });

    // 1. 3-of-3 squadron: Alice puts v1 and Bob co-signs (2 of 3 -> stays pending, no active policy).
    const v1Pending = await signPolicy(msAddr, alice, {
      version: 1,
      allowedPrograms: [Keypair.generate().publicKey.toBase58()],
      agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v1Pending, { principal: alice.address });
    const bobCoSig = await host.addPolicySignature(
      msAddr,
      { hash: v1Pending.hash, signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v1Pending)) },
      { principal: bob.address },
    );
    assert.equal(bobCoSig.state, "waitingForSignatures");
    assert.equal(host.getActivePolicy(msAddr), null);
    assert.equal(host.getPolicy(msAddr), null, "getPolicy must never fall back to a pending policy");

    // 2. On-chain threshold drops 3 -> 2. Pending v1 is NOT promoted automatically!
    setMultisigThreshold(svm, msPda, 2);
    now += 10_000;

    const pendingStateAfterDrop = await host.getPendingPolicyState(msAddr);
    assert.equal(pendingStateAfterDrop?.approval.state, "unverified");
    assert.match(pendingStateAfterDrop?.approval.message ?? "", /never promotes a pending policy/i);
    assert.equal(host.getActivePolicy(msAddr), null);

    const viewAfterDrop = await host.getAgent(msAddr);
    assert.notEqual(viewAfterDrop?.policyApproval?.state, "approved", "never-promoted pending policy must never show approved");

    // Runner proposes NOTHING, evaluates NO pending rules, emits ZERO policy.breach alerts, and says why.
    const runWithoutActive = await host.runNow(msAddr);
    assert.equal(runWithoutActive.status, "advised");
    assert.equal(runWithoutActive.policyHash, "0".repeat(64));
    assert.equal(runWithoutActive.options.length, 0);
    assert.match(runWithoutActive.error ?? "", /no active policy/i);
    assert.equal(rpcHarness.sent.length, 0, "agent must never propose under a never-promoted pending policy");
    assert.equal(alerts.filter((a) => a.type === "policy.breach").length, 0);

    // Auditor uses ONLY active policy (none here), never pending v1's allowedPrograms!
    createVaultTransaction(svm, squad, [new TransactionInstruction({
      programId: SystemProgram.programId,
      data: systemTransferData(1_000_000n),
      keys: [
        { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
        { pubkey: alice.keypair.publicKey, isSigner: false, isWritable: true },
      ],
    })]);
    requireSuccess(propose(svm, squad));
    const auditNoActive = await host.auditSquadron(msAddr, "schedule");
    assert.equal(auditNoActive?.audited.length, 1);
    assert.equal(auditNoActive?.audited[0]!.record.policyHash, "0".repeat(64));
    assert.ok(
      !auditNoActive?.audited[0]!.findings.some((f) => f.check === "policy"),
      "auditor must not enforce an unpromoted pending policy's allowedPrograms",
    );

    // 3. Defense-in-depth pruning guard: if an audit proposal/attempt references a pending hash,
    // prunePendingPolicies must NEVER delete that pending policy or its signatures even past expiry.
    const legacyPendingHash = v1Pending.hash;
    host.store.appendAttempt({
      kind: "attempt",
      runId: "run-legacy-prune-check",
      multisig: msAddr,
      breachKey: "runway",
      optionId: "swap.runway.sol",
      transactionIndex: "99",
      policyHash: legacyPendingHash,
      inputsHash: "1".repeat(64),
      at: now,
    });
    host.store.prunePendingPolicies(now + 10_000_000);
    assert.equal(
      Number(core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policies WHERE multisig = ? AND hash = ?").get(msAddr, legacyPendingHash)?.n ?? 0),
      1,
      "pruning must never delete a pending policy referenced by a proposal/attempt",
    );
    assert.equal(
      Number(core.store.db.prepare("SELECT COUNT(*) AS n FROM agent_pending_policy_signatures WHERE multisig = ? AND policy_hash = ?").get(msAddr, legacyPendingHash)?.n ?? 0),
      1,
      "pruning must never delete signatures of a pending policy referenced by a proposal/attempt",
    );

    // 4. Restore threshold = 3, expire v1Pending (put a fresh v1 after expiry) and test CONCURRENT co-signs!
    setMultisigThreshold(svm, msPda, 3);
    now += 3_600_001;
    const v1Concurrent = await signPolicy(msAddr, alice, {
      version: 1,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(msAddr, v1Concurrent, { principal: alice.address });
    const msg1 = policySigningMessage(msAddr, v1Concurrent);
    const [resBob, resCarol] = await Promise.all([
      host.addPolicySignature(msAddr, { hash: v1Concurrent.hash, signedBy: bob.address, sig: bob.signMessage(msg1) }, { principal: bob.address }),
      host.addPolicySignature(msAddr, { hash: v1Concurrent.hash, signedBy: carol.address, sig: carol.signMessage(msg1) }, { principal: carol.address }),
    ]);
    const states = [resBob.state, resCarol.state].sort();
    assert.deepEqual(states, ["approved", "waitingForSignatures"], "concurrent co-signs must atomically promote once threshold is met");
    assert.equal(host.getActivePolicy(msAddr)?.hash, v1Concurrent.hash);
    assert.equal(host.getPendingPolicy(msAddr), null);

    // Explicit promotion event is durably recorded and protected by append-only SQLite triggers.
    const promotion = host.store.getPolicyPromotion(msAddr, 1);
    assert.ok(promotion);
    assert.equal(promotion!.policyHash, v1Concurrent.hash);
    assert.equal(promotion!.thresholdAtPromotion, 3);
    assert.equal(promotion!.signerCount, 3);
    assert.throws(
      () => core.store.db.prepare("DELETE FROM agent_policy_promotions WHERE multisig = ?").run(msAddr),
      /append-only/,
    );
    assert.throws(
      () => core.store.db.prepare("UPDATE agent_policy_promotions SET threshold_at_promotion = 1 WHERE multisig = ?").run(msAddr),
      /append-only/,
    );

    // 5. Active policy under on-chain threshold changes:
    // 5a. Lowering threshold 3 -> 2 keeps active v1 proposing (its 3 signers still >= 2 current voting members).
    setMultisigThreshold(svm, msPda, 2);
    now += 10_000;
    const runWhileValid = await host.runNow(msAddr);
    assert.equal(runWhileValid.status, "proposed");
    assert.equal(runWhileValid.policyHash, v1Concurrent.hash);
    assert.equal(rpcHarness.sent.length, 1);

    // 5b. Promote v2 at threshold 2 (Alice + Bob only), then raise threshold 2 -> 3 (exceeding v2's 2 signers):
    // proposing is suspended until re-signed, and Carol attempting to top up active v2 receives 409 POLICY_SUSPENDED.
    const v2 = await signPolicy(msAddr, alice, {
      version: 2,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    await host.putPolicy(
      msAddr,
      v2,
      { principal: alice.address, coSignatures: [{ signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v2)) }] },
    );
    assert.equal(host.getActivePolicy(msAddr)?.hash, v2.hash);
    setMultisigThreshold(svm, msPda, 3);
    now += 10_000;
    const runSuspended = await host.runNow(msAddr);
    assert.equal(runSuspended.status, "advised");
    assert.match(runSuspended.error ?? "", /suspended/i);
    assert.equal(rpcHarness.sent.length, 1);

    await assert.rejects(
      host.addPolicySignature(
        msAddr,
        { hash: v2.hash, signedBy: carol.address, sig: carol.signMessage(policySigningMessage(msAddr, v2)) },
        { principal: carol.address },
      ),
      (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "POLICY_SUSPENDED",
    );

    // Pruning never deletes active policies or their signatures.
    host.store.prunePendingPolicies(now + 100_000_000);
    assert.equal(host.getActivePolicy(msAddr)?.hash, v2.hash);
    assert.equal(host.store.listActivePolicySignatures(msAddr, v1Concurrent.hash).length, 2);
    assert.equal(host.store.listActivePolicySignatures(msAddr, v2.hash).length, 1);
    await host.close();
  } finally {
    close();
  }
});

test("AG-19: author revisions do not extend pending expiry, over-revised drafts can be replaced immediately, and re-squatting after expiry cannot lock out other members", async () => {
  const root = tempDir("agt02-host-ag19-");
  const { core, close } = makeCore(":memory:");
  try {
    const svm = makeSvm();
    const alice = makeWallet();
    const bob = makeWallet();
    const mallory = makeWallet();
    const createKey = Keypair.generate();
    const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const msAddr = msPda.toBase58();

    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 12)) });
    const issued = keys.create(msAddr);
    const squad = setupMultisig(svm, {
      member: alice.keypair,
      createKey,
      threshold: 2,
      timeLock: 60,
      members: [
        { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: bob.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: mallory.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
    svm.airdrop(squad.vaultPda, 1_000_000_000n);
    const rpcHarness = makeLocalRpc(svm);

    const ttl = 3_600_000;
    let now = NOW;
    const host = createAgentHost(core, {
      allowedSquadrons: [msAddr],
      rpc: rpcHarness.rpc,
      keys,
      now: () => now,
      pendingPolicyTtlMs: ttl,
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [issued.key.address] }),
        balances: async () => thinBalances(squad.vaultPda.toBase58()),
        positions: async () => [],
      },
      coingecko: makeCoinGecko(() => now),
      swap: swapPlanner,
    });

    // Establish active v1 (Alice + Bob).
    const v1 = await signPolicy(msAddr, alice, { version: 1, agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } });
    await host.putPolicy(
      msAddr,
      v1,
      { principal: alice.address, coSignatures: [{ signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v1)) }] },
    );
    assert.equal(host.getActivePolicy(msAddr)?.hash, v1.hash);

    // 1. Mallory takes the pending v2 slot and revises just before expiry -> expiresAt stays fixed at NOW + ttl!
    const mRev0 = await signPolicy(msAddr, mallory, { version: 2, minRunwayMonths: 101 });
    await host.putPolicy(msAddr, mRev0, { principal: mallory.address });
    const initialPending = host.store.getPendingPolicy(msAddr, now);
    assert.equal(initialPending?.expiresAt, NOW + ttl);
    assert.equal(initialPending?.lockExpiresAt, NOW + ttl);

    now += ttl - 1_000;
    const mRev1 = await signPolicy(msAddr, mallory, { version: 2, minRunwayMonths: 102 });
    await host.putPolicy(msAddr, mRev1, { principal: mallory.address });
    const revisedPending = host.store.getPendingPolicy(msAddr, now);
    assert.equal(revisedPending?.expiresAt, NOW + ttl, "author revision must NEVER extend expiresAt");
    assert.equal(revisedPending?.lockExpiresAt, NOW + ttl, "author revision must NEVER extend lockExpiresAt");
    assert.equal(revisedPending?.revisionCount, 1);

    // 2. Even if Mallory re-submits after expiry (final-host.test.ts loop), her cumulative lock is exhausted -> Alice replaces immediately!
    for (let i = 0; i < 2; i++) {
      now += ttl - 1_000;
      const reSquat = await signPolicy(msAddr, mallory, { version: 2, minRunwayMonths: 103 + i });
      await host.putPolicy(msAddr, reSquat, { principal: mallory.address });
    }
    now += 2_000;
    const v2Alice = await signPolicy(msAddr, alice, { version: 2, minRunwayMonths: 7 });
    await host.putPolicy(msAddr, v2Alice, { principal: alice.address });
    assert.equal(host.getPendingPolicy(msAddr)?.hash, v2Alice.hash, "Alice must replace Mallory's re-squatted draft once Mallory's slot lifetime is spent");

    // Promote v2 (Bob co-signs) to start a clean v3 test for the over-revision cap.
    const a2 = await host.addPolicySignature(
      msAddr,
      { hash: v2Alice.hash, signedBy: bob.address, sig: bob.signMessage(policySigningMessage(msAddr, v2Alice)) },
      { principal: bob.address },
    );
    assert.equal(a2.state, "approved");

    // 3. Over-revision cap (MAX_PENDING_POLICY_AUTHOR_REVISIONS = 3):
    // Mallory opens v3 and revises 3 times within 10 s -> 4th revision refused, and Alice replaces immediately BEFORE ttl!
    const v3Start = now;
    const m3_0 = await signPolicy(msAddr, mallory, { version: 3, minRunwayMonths: 90 });
    await host.putPolicy(msAddr, m3_0, { principal: mallory.address });
    for (let r = 1; r <= 3; r++) {
      now += 1_000;
      const m3_r = await signPolicy(msAddr, mallory, { version: 3, minRunwayMonths: 90 + r });
      await host.putPolicy(msAddr, m3_r, { principal: mallory.address });
    }
    now += 1_000;
    const m3_4 = await signPolicy(msAddr, mallory, { version: 3, minRunwayMonths: 99 });
    await assert.rejects(
      host.putPolicy(msAddr, m3_4, { principal: mallory.address }),
      (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "PENDING_POLICY_REVISION_LIMIT",
    );
    assert.ok(now < v3Start + ttl, "still well inside the initial TTL");
    const v3Alice = await signPolicy(msAddr, alice, { version: 3, minRunwayMonths: 8 });
    await host.putPolicy(msAddr, v3Alice, { principal: alice.address });
    assert.equal(host.getPendingPolicy(msAddr)?.hash, v3Alice.hash, "Alice must be able to replace an over-revised pending version immediately");

    await host.close();
  } finally {
    close();
  }
});

test("AG-20: 25 watcher events coalesce per squadron for runs and audits, respect minimum intervals and global concurrency caps, and pollAll stays fair across slow/busy squadrons", async (t) => {
  const root = tempDir("agt02-host-ag20-");
  const { core, close } = makeCore(":memory:");
  try {
    const svm = makeSvm();
    const alice = makeWallet();
    const bob = makeWallet();
    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 13)) });

    // Create 5 distinct squadrons (A..E) so we can test coalescing, min intervals, global concurrency cap (2), and fair pollAll.
    const squads: { addr: Address; vault: Address; agentKey: Address }[] = [];
    for (let i = 0; i < 5; i++) {
      const createKey = Keypair.generate();
      const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
      const addr = msPda.toBase58();
      const issued = keys.create(addr);
      const squad = setupMultisig(svm, {
        member: alice.keypair,
        createKey,
        threshold: 2,
        timeLock: 60,
        members: [
          { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: bob.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
        ],
      });
      svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
      svm.airdrop(squad.vaultPda, 1_000_000_000n);
      squads.push({ addr, vault: squad.vaultPda.toBase58(), agentKey: issued.key.address });
    }
    squads.sort((a, b) => a.addr.localeCompare(b.addr));
    const [sqA, sqB, sqC, sqD, sqE] = squads as [
      { addr: Address; vault: Address; agentKey: Address },
      { addr: Address; vault: Address; agentKey: Address },
      { addr: Address; vault: Address; agentKey: Address },
      { addr: Address; vault: Address; agentKey: Address },
      { addr: Address; vault: Address; agentKey: Address },
    ];
    const vaultByMs = new Map(squads.map((s) => [s.addr, s.vault]));
    const agentByMs = new Map(squads.map((s) => [s.addr, s.agentKey]));
    const rpcHarness = makeLocalRpc(svm);

    let now = NOW;
    let priceCalls = 0;
    let auditScanCalls = 0;
    let activeRuns = 0;
    let peakRuns = 0;
    let activeAudits = 0;
    let peakAudits = 0;
    let slowMultisig: Address | null = null;
    let slowGate: Promise<void> | null = null;
    const slowEntered = Promise.withResolvers<void>();
    let overlap = false;

    const baseCg = makeCoinGecko(() => now);
    const host = createAgentHost(core, {
      allowedSquadrons: squads.map((s) => s.addr),
      rpc: rpcHarness.rpc,
      keys,
      now: () => now,
      webOrigin: "https://treasury.example",
      minRunIntervalMs: 5_000,
      minAuditIntervalMs: 5_000,
      maxConcurrentRuns: 2,
      maxConcurrentAudits: 2,
      pollConcurrency: 1,
      pollSquadronTimeoutMs: 80,
      auditLoadProposals: async () => {
        auditScanCalls++;
        activeAudits++;
        peakAudits = Math.max(peakAudits, activeAudits);
        try {
          if (overlap) await new Promise<void>((resolve) => setImmediate(resolve));
          return [];
        } finally {
          activeAudits--;
        }
      },
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agentByMs.get(m)!] }),
        balances: async (snap) => {
          activeRuns++;
          peakRuns = Math.max(peakRuns, activeRuns);
          try {
            if (snap.multisig === slowMultisig && slowGate) {
              slowEntered.resolve();
              await slowGate;
            } else if (overlap) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            return thinBalances(vaultByMs.get(snap.multisig)!);
          } finally {
            activeRuns--;
          }
        },
        positions: async () => [],
      },
      coingecko: {
        ...baseCg,
        async prices(mints) {
          priceCalls++;
          return baseCg.prices(mints);
        },
      },
      swap: swapPlanner,
    });

    // Store active advise-only policy on every squadron.
    for (const s of squads) {
      const pol = await signPolicy(s.addr, alice, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } });
      await host.putPolicy(
        s.addr,
        pol,
        { principal: alice.address, coSignatures: [{ signedBy: bob.address, sig: bob.signMessage(policySigningMessage(s.addr, pol)) }] },
      );
      host.store.saveProfile(s.addr, { duties: ["watch", "audit"], updatedAt: now });
    }

    // 1. Exact AG-20 proof: 25 watcher.proposal events for sqA coalesce to <= 2 runs, <= 2 price calls, and <= 2 audit scans.
    const priceBefore = priceCalls;
    const auditBefore = auditScanCalls;
    for (let i = 0; i < 25; i++) {
      host.enqueueWatcherEvent({ kind: "watcher.proposal", multisig: sqA.addr, detail: `proposal:${100 + i}` });
    }
    await host.drain();
    const runsA = host.listRuns(sqA.addr, { limit: 100 }).filter((r) => String(r.trigger).startsWith("watcher.proposal")).length;
    const deltaPrices = priceCalls - priceBefore;
    const deltaAudits = auditScanCalls - auditBefore;
    assert.ok(runsA >= 1 && runsA <= 2, `25 watcher events produced ${runsA} runner runs (expected 1..2)`);
    assert.ok(deltaPrices >= 1 && deltaPrices <= 2, `25 watcher events produced ${deltaPrices} market price calls (expected 1..2)`);
    assert.ok(deltaAudits >= 1 && deltaAudits <= 2, `25 watcher events produced ${deltaAudits} audit scans (expected 1..2)`);

    // 2. Sequential events inside the 5_000 ms per-squadron minimum interval are throttled for both runs and audits.
    for (let i = 0; i < 5; i++) {
      now += 200;
      const res = await host.handleWatcherEvent({ kind: "watcher.proposal", multisig: sqA.addr, detail: `seq:${i}` });
      assert.equal(res, null);
    }
    assert.equal(host.listRuns(sqA.addr, { limit: 100 }).filter((r) => String(r.trigger).startsWith("watcher.proposal")).length, runsA);
    assert.equal(auditScanCalls - auditBefore, deltaAudits);

    // 3. Global concurrency cap (maxConcurrentRuns=2, maxConcurrentAudits=2) across 5 squadrons firing simultaneously.
    now += 10_000;
    peakRuns = 0;
    peakAudits = 0;
    overlap = true;
    for (const s of [sqA, sqB, sqC, sqD, sqE]) {
      host.enqueueWatcherEvent({ kind: "watcher.proposal", multisig: s.addr, detail: "fanout" });
    }
    await host.drain();
    overlap = false;
    assert.ok(peakRuns >= 1 && peakRuns <= 2, `global run concurrency exceeded cap 2: peak=${peakRuns}`);
    assert.ok(peakAudits >= 1 && peakAudits <= 2, `global audit concurrency exceeded cap 2: peak=${peakAudits}`);

    // 4. Fair pollAll: sqA stalls behind slowGate; even with pollConcurrency=1 and pollSquadronTimeoutMs=80,
    // pollAll finishes quickly (bounded!) and still runs sqB..sqE instead of stalling behind sqA.
    now += 10_000;
    const beforeCounts = new Map([sqB, sqC, sqD, sqE].map((s) => [s.addr, host.listRuns(s.addr, { limit: 100 }).length]));
    const releaseSlow = Promise.withResolvers<void>();
    slowMultisig = sqA.addr;
    slowGate = releaseSlow.promise;
    // Time out only the deliberately stalled read. On a loaded machine healthy
    // RPC fixtures and local signature checks can themselves take over 80 ms.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => releaseSlow.resolve());
    const firstPoll = host.pollAll();
    await slowEntered.promise;
    t.mock.timers.tick(79);
    await Promise.resolve();
    assert.equal(activeRuns, 1);
    t.mock.timers.tick(1);
    const pollRes = await firstPoll;
    assert.deepEqual(pollRes.errors, [sqA.addr], "only the deliberately stalled read times out");
    for (const s of [sqB, sqC, sqD, sqE]) {
      assert.equal(
        host.listRuns(s.addr, { limit: 100 }).length,
        beforeCounts.get(s.addr)! + 1,
        `squadron ${s.addr} must still run during pollAll despite slow squadron A`,
      );
    }

    // 5. While sqA is STILL busy, a second pollAll skips sqA immediately (0 timeout delay!) and advances sqB..sqE.
    now += 10_000;
    const beforeSkipCounts = new Map([sqB, sqC, sqD, sqE].map((s) => [s.addr, host.listRuns(s.addr, { limit: 100 }).length]));
    // No clock advance is available to this poll. Queuing a second wait on A
    // would prevent the promise from resolving.
    const skipRes = await host.pollAll();
    assert.deepEqual(skipRes.errors, [], "busy A is skipped and the other four complete");
    assert.equal(activeRuns, 1, "the original slow read stays in flight");
    for (const s of [sqB, sqC, sqD, sqE]) {
      assert.equal(host.listRuns(s.addr, { limit: 100 }).length, beforeSkipCounts.get(s.addr)! + 1);
    }

    releaseSlow.resolve();
    slowGate = null;
    slowMultisig = null;
    await host.close();
  } finally {
    close();
  }
});

test("AG-23: verified execute lookup pages through both endpoints up to creation slot and falls back to transactionPda so spam signatures cannot hide a real execute", async () => {
  const multisigAddr = Keypair.generate().publicKey.toBase58();
  const index = "7";
  const member = Keypair.generate();
  const proposal = proposalPda(multisigAddr, 7n);
  const txPdaAddr = transactionPda(multisigAddr, 7n);
  const disc = createHash("sha256").update("global:vault_transaction_execute").digest().subarray(0, 8);
  const msg = new TransactionMessage({
    payerKey: member.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [
      new TransactionInstruction({
        programId: new PublicKey(SQUADS_PROGRAM_ID),
        keys: [
          { pubkey: new PublicKey(multisigAddr), isSigner: false, isWritable: false },
          { pubkey: new PublicKey(proposal), isSigner: false, isWritable: true },
          { pubkey: new PublicKey(txPdaAddr), isSigner: false, isWritable: false },
          { pubkey: member.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from(disc),
      }),
    ],
  }).compileToV0Message();
  const execTx = new VersionedTransaction(msg);
  execTx.sign([member]);
  const execSig = encodeBase58(execTx.signatures[0]!);
  const execB64 = Buffer.from(execTx.serialize()).toString("base64");

  const makePaginatedFetcher = (
    byAddress: Record<string, { signature: Sig; slot?: number }[]>,
    stats: { pagesByUrl: Record<string, number>; pagesByAddr: Record<string, number> },
  ): typeof fetch => (async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
    if (body.method === "getSignaturesForAddress") {
      const addr = body.params[0] as Address;
      const cfg = (body.params[1] ?? {}) as { limit?: number; before?: Sig; until?: Sig };
      stats.pagesByUrl[url] = (stats.pagesByUrl[url] ?? 0) + 1;
      stats.pagesByAddr[addr] = (stats.pagesByAddr[addr] ?? 0) + 1;
      const list = byAddress[addr] ?? [];
      let start = 0;
      if (cfg.before !== undefined) {
        const idx = list.findIndex((item) => item.signature === cfg.before);
        start = idx >= 0 ? idx + 1 : list.length;
      }
      let slice = list.slice(start);
      if (cfg.until !== undefined) {
        const untilIdx = slice.findIndex((item) => item.signature === cfg.until);
        if (untilIdx >= 0) slice = slice.slice(0, untilIdx);
      }
      const page = slice.slice(0, cfg.limit ?? 100).map((item) => ({
        signature: item.signature,
        ...(item.slot !== undefined ? { slot: item.slot } : {}),
        err: null,
        confirmationStatus: "finalized",
      }));
      return Response.json({ jsonrpc: "2.0", id: 1, result: page });
    }
    if (body.method === "getTransaction") {
      const sig = body.params[0] as Sig;
      if (sig === execSig) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { slot: 500, meta: { err: null }, transaction: [execB64, "base64"] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    }
    return new Response("{}", { status: 400 });
  }) as typeof fetch;

  const baseOpts = {
    primaryRpcUrl: "http://rpc-a.test",
    secondaryRpcUrl: "http://rpc-b.test",
    rpc: { readVerified: async () => { throw new Error("no ALT"); } } as unknown as Pick<RpcClient, "readVerified">,
  };

  const makeStats = (): { pagesByUrl: Record<string, number>; pagesByAddr: Record<string, number> } => ({
    pagesByUrl: {},
    pagesByAddr: {},
  });

  // 1. Exact AG-23 proof: 20 newer spam signatures on proposalPda do NOT hide execSig.
  const spam20 = Array.from({ length: 20 }, (_, i) => ({ signature: encodeBase58(randomBytes(64)), slot: 700 - i }));
  const stats1 = makeStats();
  const found20 = await createVerifiedExecuteSignatureLookup({
    ...baseOpts,
    fetcher: makePaginatedFetcher({ [proposal]: [...spam20, { signature: execSig, slot: 500 }] }, stats1),
  })(multisigAddr, index);
  assert.equal(found20, execSig, "20 newer spam signatures must not hide the real execute");

  // 2. Multi-page `before` pagination across BOTH endpoints (65 spam sigs with page limit 20 -> found on page 4).
  const spam65 = Array.from({ length: 65 }, (_, i) => ({ signature: encodeBase58(randomBytes(64)), slot: 800 - i }));
  const stats2 = makeStats();
  const foundPaged = await createVerifiedExecuteSignatureLookup({
    ...baseOpts,
    limit: 20,
    maxPages: 10,
    fetcher: makePaginatedFetcher({ [proposal]: [...spam65, { signature: execSig, slot: 500 }] }, stats2),
  })(multisigAddr, index, { minSlot: 450 });
  assert.equal(foundPaged, execSig, "65 newer spam signatures across 4 pages must still find execSig");
  assert.equal(stats2.pagesByUrl["http://rpc-a.test"], 4);
  assert.equal(stats2.pagesByUrl["http://rpc-b.test"], 4);

  // 3. Creation-slot (`minSlot`) stops pagination cleanly without scanning older pre-creation history.
  const afterCreation = Array.from({ length: 15 }, (_, i) => ({ signature: encodeBase58(randomBytes(64)), slot: 520 - i }));
  const beforeCreation = Array.from({ length: 200 }, (_, i) => ({ signature: encodeBase58(randomBytes(64)), slot: 400 - i }));
  const stats3 = makeStats();
  const stoppedAtSlot = await createVerifiedExecuteSignatureLookup({
    ...baseOpts,
    limit: 20,
    maxPages: 10,
    fetcher: makePaginatedFetcher(
      { [proposal]: [...afterCreation, ...beforeCreation], [txPdaAddr]: [...afterCreation, ...beforeCreation] },
      stats3,
    ),
  })(multisigAddr, index, { minSlot: 450 });
  assert.equal(stoppedAtSlot, null);
  assert.equal(stats3.pagesByAddr[proposal], 2, "must stop at page 1 per endpoint when crossing minSlot (2 calls = 1 primary + 1 secondary)");
  assert.equal(stats3.pagesByAddr[txPdaAddr], 2);

  // 4. Fallback to transactionPda when proposalPda is flooded past maxPages * limit.
  const heavyProposalSpam = Array.from({ length: 120 }, (_, i) => ({ signature: encodeBase58(randomBytes(64)), slot: 900 - i }));
  const stats4 = makeStats();
  const foundViaTxPda = await createVerifiedExecuteSignatureLookup({
    ...baseOpts,
    limit: 20,
    maxPages: 5,
    fetcher: makePaginatedFetcher(
      {
        [proposal]: [...heavyProposalSpam, { signature: execSig, slot: 500 }],
        [txPdaAddr]: [{ signature: execSig, slot: 500 }],
      },
      stats4,
    ),
  })(multisigAddr, index, { minSlot: 450 });
  assert.equal(foundViaTxPda, execSig, "fallback scan on transactionPda must find execSig when proposalPda is flooded");
  assert.equal(stats4.pagesByAddr[proposal], 10, "proposalPda scan must stay bounded at maxPages=5 per endpoint");
  assert.equal(stats4.pagesByAddr[txPdaAddr], 2, "transactionPda scan finds execSig on page 1");
});

test("AG-24: closed-proposal lookup pre-filters unrelated txs cheaply, stays within per-run RPC budget under 1000-tx spam, resumes incrementally without rescanning, and never looks up decided proposals again", async () => {
  const multisigAddr = Keypair.generate().publicKey.toBase58();
  const otherMultisig = Keypair.generate().publicKey.toBase58();
  const index = "9";
  const member = Keypair.generate();
  const outsider = Keypair.generate();
  const proposal = proposalPda(multisigAddr, 9n);
  const txPdaAddr = transactionPda(multisigAddr, 9n);
  const execDisc = createHash("sha256").update("global:vault_transaction_execute").digest().subarray(0, 8);
  const closeDisc = createHash("sha256").update("global:vault_transaction_accounts_close").digest().subarray(0, 8);
  const rejectDisc = createHash("sha256").update("global:proposal_reject").digest().subarray(0, 8);

  const buildSigned = (payer: Keypair, instructions: TransactionInstruction[]): { sig: Sig; b64: string } => {
    const msg = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions,
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([payer]);
    return { sig: encodeBase58(tx.signatures[0]!), b64: Buffer.from(tx.serialize()).toString("base64") };
  };

  const realExec = buildSigned(member, [
    new TransactionInstruction({
      programId: new PublicKey(SQUADS_PROGRAM_ID),
      keys: [
        { pubkey: new PublicKey(multisigAddr), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(proposal), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(txPdaAddr), isSigner: false, isWritable: false },
        { pubkey: member.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from(execDisc),
    }),
  ]);
  const closeTx = buildSigned(outsider, [
    new TransactionInstruction({
      programId: new PublicKey(SQUADS_PROGRAM_ID),
      keys: [
        { pubkey: new PublicKey(multisigAddr), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(proposal), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(txPdaAddr), isSigner: false, isWritable: true },
        { pubkey: member.publicKey, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from(closeDisc),
    }),
  ]);
  const wrongSignerExec = buildSigned(outsider, [
    new TransactionInstruction({
      programId: new PublicKey(SQUADS_PROGRAM_ID),
      keys: [
        { pubkey: new PublicKey(otherMultisig), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(proposal), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(txPdaAddr), isSigner: false, isWritable: false },
        { pubkey: outsider.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from(execDisc),
    }),
  ]);
  const makeSpamTransfer = () => buildSigned(outsider, [
    new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [
        { pubkey: outsider.publicKey, isSigner: true, isWritable: true },
        { pubkey: outsider.publicKey, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(proposal), isSigner: false, isWritable: false },
      ],
      data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    }),
  ]);
  const rejectTx = buildSigned(member, [
    new TransactionInstruction({
      programId: new PublicKey(SQUADS_PROGRAM_ID),
      keys: [
        { pubkey: new PublicKey(multisigAddr), isSigner: false, isWritable: false },
        { pubkey: member.publicKey, isSigner: true, isWritable: true },
        { pubkey: new PublicKey(proposal), isSigner: false, isWritable: true },
      ],
      data: Buffer.from(rejectDisc),
    }),
  ]);

  type SigEntry = {
    signature: Sig;
    slot: number;
    err?: unknown;
    confirmationStatus?: "processed" | "confirmed" | "finalized";
    secondarySlot?: number;
  };
  const makeHarness = (
    byAddress: Record<string, SigEntry[]>,
    txBySig: Map<Sig, { slot: number; b64: string }>,
  ) => {
    const stats = {
      totalCalls: 0,
      primaryGetTx: [] as Sig[],
      secondaryGetTx: [] as Sig[],
      pageCalls: 0,
    };
    const fetcher: typeof fetch = (async (input, init) => {
      const url = String(input);
      const isSecondary = url.includes("rpc-b");
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      stats.totalCalls++;
      if (body.method === "getSignaturesForAddress") {
        stats.pageCalls++;
        const addr = body.params[0] as Address;
        const cfg = (body.params[1] ?? {}) as { limit?: number; before?: Sig; until?: Sig };
        const list = byAddress[addr] ?? [];
        let start = 0;
        if (cfg.before !== undefined) {
          const i = list.findIndex((x) => x.signature === cfg.before);
          start = i >= 0 ? i + 1 : list.length;
        }
        let slice = list.slice(start);
        if (cfg.until !== undefined) {
          const u = slice.findIndex((x) => x.signature === cfg.until);
          if (u >= 0) slice = slice.slice(0, u);
        }
        const page = slice.slice(0, cfg.limit ?? 25).map((item) => ({
          signature: item.signature,
          slot: isSecondary && item.secondarySlot !== undefined ? item.secondarySlot : item.slot,
          err: item.err ?? null,
          confirmationStatus: item.confirmationStatus ?? "finalized",
        }));
        return Response.json({ jsonrpc: "2.0", id: 1, result: page });
      }
      if (body.method === "getTransaction") {
        const sig = body.params[0] as Sig;
        if (isSecondary) stats.secondaryGetTx.push(sig);
        else stats.primaryGetTx.push(sig);
        const found = txBySig.get(sig);
        if (!found) return Response.json({ jsonrpc: "2.0", id: 1, result: null });
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { slot: found.slot, meta: { err: null }, transaction: [found.b64, "base64"] },
        });
      }
      return new Response("{}", { status: 400 });
    }) as typeof fetch;
    const lookup = createVerifiedExecuteSignatureLookup({
      primaryRpcUrl: "http://rpc-a.test",
      secondaryRpcUrl: "http://rpc-b.test",
      rpc: { readVerified: async () => { throw new Error("unexpected ALT read"); } } as unknown as Pick<RpcClient, "readVerified">,
      fetcher,
    });
    return { lookup, stats };
  };

  // 1. Point 5: pre-filtering skips failed/unconfirmed/pre-creation/slot-mismatched with 0 getTransaction calls,
  //    and rejects unrelated program/instruction/signer txs on primary only (0 secondary getTransaction calls!).
  {
    const spamTransfer = makeSpamTransfer();
    const failedSig = encodeBase58(randomBytes(64));
    const processedSig = encodeBase58(randomBytes(64));
    const slotMismatchSig = encodeBase58(randomBytes(64));
    const preCreationSig = encodeBase58(randomBytes(64));
    const txMap = new Map<Sig, { slot: number; b64: string }>([
      [spamTransfer.sig, { slot: 510, b64: spamTransfer.b64 }],
      [closeTx.sig, { slot: 509, b64: closeTx.b64 }],
      [wrongSignerExec.sig, { slot: 508, b64: wrongSignerExec.b64 }],
      [realExec.sig, { slot: 500, b64: realExec.b64 }],
    ]);
    const h = makeHarness(
      {
        [proposal]: [
          { signature: failedSig, slot: 520, err: { InstructionError: [0, "Custom"] } },
          { signature: processedSig, slot: 519, confirmationStatus: "processed" },
          { signature: slotMismatchSig, slot: 518, secondarySlot: 517 },
          { signature: spamTransfer.sig, slot: 510 },
          { signature: closeTx.sig, slot: 509 },
          { signature: wrongSignerExec.sig, slot: 508 },
          { signature: realExec.sig, slot: 500 },
          { signature: preCreationSig, slot: 400 },
        ],
      },
      txMap,
    );
    const out = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
      budget: createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET),
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
    });
    assert.equal(out.status, "executed");
    if (out.status === "executed") assert.equal(out.executeSig, realExec.sig);
    // 0 getTransaction calls for failed, processed, slot-mismatched, or pre-creation signatures!
    for (const skipped of [failedSig, processedSig, slotMismatchSig, preCreationSig]) {
      assert.ok(!h.stats.primaryGetTx.includes(skipped), `pre-filtered sig ${skipped} must not call getTransaction`);
    }
    // 0 secondary getTransaction calls for spam transfer, close tx, or wrong-signer tx!
    assert.deepEqual(
      h.stats.secondaryGetTx,
      [realExec.sig],
      "only transactions matching SQUADS_PROGRAM_ID, instruction discriminator, and signer set may fetch secondary getTransaction",
    );
  }

  // 2. Exact AG-24 attack: 1,000 cheap successful spam txs on proposalPda; clean transactionPda.
  //    Must find execSig on Run 1 within the 60-call per-run lookup budget (instead of ~2,020 calls!).
  {
    const spam1000 = Array.from({ length: 1_000 }, (_, i) => {
      const tx = makeSpamTransfer();
      return { sig: tx.sig, b64: tx.b64, slot: 2000 - i };
    });
    const txMap = new Map<Sig, { slot: number; b64: string }>([
      ...spam1000.map((s) => [s.sig, { slot: s.slot, b64: s.b64 }] as const),
      [closeTx.sig, { slot: 505, b64: closeTx.b64 }],
      [realExec.sig, { slot: 500, b64: realExec.b64 }],
    ]);
    const h = makeHarness(
      {
        [proposal]: [
          ...spam1000.map((s) => ({ signature: s.sig, slot: s.slot })),
          { signature: closeTx.sig, slot: 505 },
          { signature: realExec.sig, slot: 500 },
        ],
        [txPdaAddr]: [
          { signature: closeTx.sig, slot: 505 },
          { signature: realExec.sig, slot: 500 },
        ],
      },
      txMap,
    );
    const budget = createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET);
    const out = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      budget,
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      executeSigners: [member.publicKey.toBase58()],
    });
    assert.equal(out.status, "executed");
    if (out.status === "executed") assert.equal(out.executeSig, realExec.sig);
    assert.ok(
      h.stats.totalCalls <= DEFAULT_LOOKUP_RUN_RPC_BUDGET,
      `1,000-tx proposalPda spam must stay within ${DEFAULT_LOOKUP_RUN_RPC_BUDGET}-call budget, used ${h.stats.totalCalls}`,
    );
    assert.deepEqual(h.stats.secondaryGetTx, [realExec.sig]);
  }

  // 3. Worst-case double-PDA spam (60 spam txs on BOTH proposalPda AND transactionPda) + post-close spam injection:
  //    Each run stays strictly <= 60 RPC calls & <= 50 sigs/proposal, persists cursors, never rescans,
  //    ignores post-close spam, and finds execute on Run 3!
  {
    const pSpam = Array.from({ length: 60 }, (_, i) => ({ ...makeSpamTransfer(), slot: 1500 - i }));
    const tSpam = Array.from({ length: 60 }, (_, i) => ({ ...makeSpamTransfer(), slot: 1500 - i }));
    const txMap = new Map<Sig, { slot: number; b64: string }>([
      ...pSpam.map((s) => [s.sig, { slot: s.slot, b64: s.b64 }] as const),
      ...tSpam.map((s) => [s.sig, { slot: s.slot, b64: s.b64 }] as const),
      [realExec.sig, { slot: 500, b64: realExec.b64 }],
    ]);
    const propList: SigEntry[] = [...pSpam.map((s) => ({ signature: s.sig, slot: s.slot })), { signature: realExec.sig, slot: 500 }];
    const txList: SigEntry[] = [...tSpam.map((s) => ({ signature: s.sig, slot: s.slot })), { signature: realExec.sig, slot: 500 }];
    const h = makeHarness({ [proposal]: propList, [txPdaAddr]: txList }, txMap);

    // Run 1: scans 25 on proposalPda + 25 on transactionPda -> unfinished with cursors.
    const r1 = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      budget: createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET),
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      executeSigners: [member.publicKey.toBase58()],
    });
    assert.equal(r1.status, "unfinished");
    assert.ok(h.stats.totalCalls <= DEFAULT_LOOKUP_RUN_RPC_BUDGET, `Run 1 exceeded 60-call budget: ${h.stats.totalCalls}`);
    const run1Checked = new Set(h.stats.primaryGetTx);
    assert.equal(run1Checked.size, 50);

    // Inject 200 NEW post-close spam txs at the front of BOTH PDAs: Run 2 uses `before` cursor and ignores them!
    for (let i = 0; i < 200; i++) {
      const s = makeSpamTransfer();
      txMap.set(s.sig, { slot: 3000 + i, b64: s.b64 });
      propList.unshift({ signature: s.sig, slot: 3000 + i });
      txList.unshift({ signature: s.sig, slot: 3000 + i });
    }
    const callsBeforeRun2 = h.stats.totalCalls;
    const primaryBeforeRun2 = h.stats.primaryGetTx.length;
    const r2 = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      cursor: (r1 as { status: "unfinished"; cursor: ExecuteLookupCursor }).cursor,
      budget: createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET),
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      executeSigners: [member.publicKey.toBase58()],
    });
    assert.equal(r2.status, "unfinished");
    assert.ok(h.stats.totalCalls - callsBeforeRun2 <= DEFAULT_LOOKUP_RUN_RPC_BUDGET);
    const run2Checked = h.stats.primaryGetTx.slice(primaryBeforeRun2);
    for (const sig of run2Checked) {
      assert.ok(!run1Checked.has(sig), "Run 2 must NEVER rescan a signature already scanned in Run 1");
    }

    // Run 3: finishes remaining 10 spam sigs and finds realExec!
    const r3 = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      cursor: (r2 as { status: "unfinished"; cursor: ExecuteLookupCursor }).cursor,
      budget: createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET),
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      executeSigners: [member.publicKey.toBase58()],
    });
    assert.equal(r3.status, "executed");
    if (r3.status === "executed") assert.equal(r3.executeSig, realExec.sig);
  }

  // 4. Complete scan seeing proposal_reject (and no execute) decides `rejected` (not null/re-scanned).
  {
    const txMap = new Map<Sig, { slot: number; b64: string }>([
      [closeTx.sig, { slot: 505, b64: closeTx.b64 }],
      [rejectTx.sig, { slot: 502, b64: rejectTx.b64 }],
    ]);
    const h = makeHarness(
      {
        [proposal]: [
          { signature: closeTx.sig, slot: 505 },
          { signature: rejectTx.sig, slot: 502 },
        ],
        [txPdaAddr]: [{ signature: closeTx.sig, slot: 505 }],
      },
      txMap,
    );
    const out = await h.lookup.inspect(multisigAddr, index, {
      minSlot: 450,
      budget: createLookupRunBudget(DEFAULT_LOOKUP_RUN_RPC_BUDGET),
      maxSignatures: DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
    });
    assert.equal(out.status, "rejected");
  }

  // 5. End-to-end AgentHost + SQLite append-only store: closed rejected proposal spammed on BOTH PDAs
  //    resumes across runs via SQLite cursors without rescanning, stores `rejected`, and makes 0 lookup
  //    calls on all subsequent runs (including after host restart).
  {
    const root = tempDir("agt02-ag24-host-e2e-");
    const dbPath = join(root, "ag24.sqlite");
    const keysDir = join(root, "keys");
    const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));
    const svm = makeSvm();
    const alice = makeWallet();
    const createKey = Keypair.generate();
    const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
    const msAddr = msPda.toBase58();
    const keys = new AgentKeyService({ dir: keysDir, secret });
    const issued = keys.create(msAddr);
    const squad = setupMultisig(svm, {
      member: alice.keypair,
      createKey,
      threshold: 1,
      timeLock: 0,
      members: [
        { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
        { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      ],
    });
    svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
    const baseRpcHarness = makeLocalRpc(svm);
    const e2eRpc: RpcClient = {
      ...baseRpcHarness.rpc,
      getProgramAccounts: async () => [],
    };

    const p1 = proposalPda(msAddr, 1n);
    const t1 = transactionPda(msAddr, 1n);
    const rej1 = buildSigned(alice.keypair, [
      new TransactionInstruction({
        programId: new PublicKey(SQUADS_PROGRAM_ID),
        keys: [
          { pubkey: new PublicKey(msAddr), isSigner: false, isWritable: false },
          { pubkey: alice.keypair.publicKey, isSigner: true, isWritable: true },
          { pubkey: new PublicKey(p1), isSigner: false, isWritable: true },
        ],
        data: Buffer.from(rejectDisc),
      }),
    ]);
    const baseSlot = Number(svm.getClock().slot);
    const pSpam35 = Array.from({ length: 35 }, (_, i) => ({ ...makeSpamTransfer(), slot: baseSlot + 900 - i }));
    const tSpam35 = Array.from({ length: 35 }, (_, i) => ({ ...makeSpamTransfer(), slot: baseSlot + 900 - i }));
    const txMap = new Map<Sig, { slot: number; b64: string }>([
      ...pSpam35.map((s) => [s.sig, { slot: s.slot, b64: s.b64 }] as const),
      ...tSpam35.map((s) => [s.sig, { slot: s.slot, b64: s.b64 }] as const),
      [rej1.sig, { slot: baseSlot + 100, b64: rej1.b64 }],
    ]);
    const h = makeHarness(
      {
        [p1]: [...pSpam35.map((s) => ({ signature: s.sig, slot: s.slot })), { signature: rej1.sig, slot: baseSlot + 100 }],
        [t1]: [...tSpam35.map((s) => ({ signature: s.sig, slot: s.slot }))],
      },
      txMap,
    );

    let now = NOW;
    const { core, close } = makeCore(dbPath);
    try {
      const host = createAgentHost(core, {
        allowedSquadrons: [msAddr],
        rpc: e2eRpc,
        keys,
        executeSignature: h.lookup,
        coingecko: makeCoinGecko(() => now),
        swap: swapPlanner,
        minRunIntervalMs: 0,
        now: () => now,
        source: {
          snapshot: (m) => loadSquadron(e2eRpc, m, { agentKeys: [issued.key.address] }),
          balances: async () => thinBalances(squad.vaultPda.toBase58()),
          positions: async () => [],
        },
      });
      const pol = await signPolicy(msAddr, alice, { agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap"] } });
      await host.putPolicy(msAddr, pol, { principal: alice.address });

      // Run 1 proposes #1.
      const run1 = await host.runNow(msAddr);
      assert.equal(run1.status, "proposed");
      assert.equal(run1.proposal?.index, "1");

      // Reject & close #1 on chain before Run 2.
      requireSuccess(sendV0(svm, alice.keypair, [alice.keypair], [
        multisig.instructions.proposalReject({ multisigPda: squad.multisigPda, transactionIndex: 1n, member: alice.keypair.publicKey }),
      ], "e2e-rej-1"));
      requireSuccess(sendV0(svm, alice.keypair, [alice.keypair], [
        multisig.instructions.vaultTransactionAccountsClose({ multisigPda: squad.multisigPda, transactionIndex: 1n, rentCollector: alice.keypair.publicKey }),
      ], "e2e-close-1"));

      // Run 2: scans 25 on proposalPda + 25 on transactionPda -> unfinished, persists cursors in SQLite, stays blocked.
      now += 60_000;
      const run2 = await host.runNow(msAddr);
      assert.equal(run2.status, "advised");
      assert.ok(run2.error && /lookup unfinished/i.test(run2.error));
      assert.ok(h.stats.totalCalls <= DEFAULT_LOOKUP_RUN_RPC_BUDGET);
      const run2PrimaryChecked = new Set(h.stats.primaryGetTx);
      assert.equal(run2PrimaryChecked.size, 50);

      // Run 3: resumes from SQLite cursor (0 rescans!), finishes remaining 10+10 spam + rej1 -> decides `rejected`!
      const primaryBeforeRun3 = h.stats.primaryGetTx.length;
      now += 60_000;
      const run3 = await host.runNow(msAddr);
      assert.equal(run3.status, "advised");
      for (const sig of h.stats.primaryGetTx.slice(primaryBeforeRun3)) {
        assert.ok(!run2PrimaryChecked.has(sig), "Run 3 must not rescan signatures already scanned in Run 2");
      }
      await host.close();
    } finally {
      close();
    }

    // Restart AgentHost on the same SQLite database: Run 4 & Run 5 must make ZERO lookup RPC calls!
    const callsAfterDecided = h.stats.totalCalls;
    const { core: core2, close: close2 } = makeCore(dbPath);
    try {
      const host2 = createAgentHost(core2, {
        allowedSquadrons: [msAddr],
        rpc: e2eRpc,
        keys: new AgentKeyService({ dir: keysDir, secret }),
        executeSignature: h.lookup,
        coingecko: makeCoinGecko(() => now),
        swap: swapPlanner,
        minRunIntervalMs: 0,
        now: () => now,
        source: {
          snapshot: (m) => loadSquadron(e2eRpc, m, { agentKeys: [issued.key.address] }),
          balances: async () => thinBalances(squad.vaultPda.toBase58()),
          positions: async () => [],
        },
      });
      now += 60_000;
      assert.equal((await host2.runNow(msAddr)).status, "advised");
      now += 60_000;
      assert.equal((await host2.runNow(msAddr)).status, "advised");
      assert.equal(h.stats.totalCalls, callsAfterDecided, "decided rejected proposal must make 0 lookup RPC calls on all later runs even after restart");
      await host2.close();
    } finally {
      close2();
    }
  }
});

test("AG-24: runDeadlineMs and auditDeadlineMs abort in-flight RPC calls, release concurrency slots, and record timeouts so 4 hung runs or audits never stall other squadrons", async () => {
  const root = tempDir("agt02-ag24-deadlines-");
  const { core, close } = makeCore(":memory:");
  try {
    const secret = ServerSecret.fromText(randomBytes(32).toString("base64"));
    const keys = new AgentKeyService({ dir: join(root, "keys"), secret });
    const svm = makeSvm();
    const alice = makeWallet();
    const bob = makeWallet();

    const makeSquad = () => {
      const createKey = Keypair.generate();
      const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
      const addr = msPda.toBase58();
      const issued = keys.create(addr);
      const squad = setupMultisig(svm, {
        member: alice.keypair,
        createKey,
        threshold: 2,
        timeLock: 0,
        members: [
          { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: bob.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
        ],
      });
      return { addr, squad, agentKey: issued.key.address, vault: squad.vaultPda.toBase58() };
    };

    const [sq1, sq2, sq3, sq4, sq5] = [makeSquad(), makeSquad(), makeSquad(), makeSquad(), makeSquad()];
    const hungMultisigs = new Set<Address>([sq1.addr, sq2.addr, sq3.addr, sq4.addr]);
    const agentByMs = new Map([sq1, sq2, sq3, sq4, sq5].map((s) => [s.addr, s.agentKey]));
    const vaultByMs = new Map([sq1, sq2, sq3, sq4, sq5].map((s) => [s.addr, s.vault]));
    const rpcHarness = makeLocalRpc(svm);

    let now = NOW;
    const baseCg = makeCoinGecko(() => now);
    const observedRunSignals: AbortSignal[] = [];
    let hangActive = true;
    let sq5AuditCompleted = false;

    const host = createAgentHost(core, {
      allowedSquadrons: [sq1.addr, sq2.addr, sq3.addr, sq4.addr, sq5.addr],
      rpc: rpcHarness.rpc,
      keys,
      webOrigin: "https://treasury.example",
      maxConcurrentRuns: 4,
      maxConcurrentAudits: 4,
      runDeadlineMs: 120,
      auditDeadlineMs: 120,
      minRunIntervalMs: 0,
      minAuditIntervalMs: 0,
      now: () => now,
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agentByMs.get(m)!] }),
        balances: async (snap) => {
          if (hangActive && hungMultisigs.has(snap.multisig)) {
            await new Promise<void>(() => {});
          }
          return thinBalances(vaultByMs.get(snap.multisig)!);
        },
        positions: async () => [],
      },
      executeSignature: (_ms, _idx, hint) => {
        if (hint?.signal) observedRunSignals.push(hint.signal);
        return null;
      },
      auditLoadSquadron: async (_rpc, m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agentByMs.get(m)!] }),
      auditLoadProposals: async (_rpc, m) => {
        if (hangActive && hungMultisigs.has(m)) {
          await new Promise<void>(() => {});
        }
        if (m === sq5.addr) sq5AuditCompleted = true;
        return [];
      },
      coingecko: baseCg,
      swap: swapPlanner,
    });

    for (const s of [sq1, sq2, sq3, sq4, sq5]) {
      const pol = await signPolicy(s.addr, alice, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } });
      await host.putPolicy(s.addr, pol, {
        principal: alice.address,
        coSignatures: [{ signedBy: bob.address, sig: bob.signMessage(policySigningMessage(s.addr, pol)) }],
      });
      host.store.saveProfile(s.addr, { duties: ["watch", "audit"], updatedAt: now });
    }

    // 1. Start 4 hung runs occupying ALL 4 global run slots, then start sq5.
    //    Within runDeadlineMs (120 ms), all 4 hung runs MUST abort, release their slots, record timeouts,
    //    and let sq5 run to completion cleanly!
    const runStart = Date.now();
    const runResults = await Promise.all([
      host.runNow(sq1.addr),
      host.runNow(sq2.addr),
      host.runNow(sq3.addr),
      host.runNow(sq4.addr),
      host.runNow(sq5.addr),
    ]);
    const runElapsed = Date.now() - runStart;
    assert.ok(runElapsed < 3_000, `4 hung runs + sq5 must finish promptly via runDeadlineMs, took ${runElapsed} ms`);
    assert.equal(host.budgetStatus().activeRuns, 0, "all 4 run slots must be released after deadline timeout");
    for (let i = 0; i < 4; i++) {
      const res = runResults[i]!;
      assert.equal(res.status, "error");
      assert.ok(res.error && /timed out/i.test(res.error));
      const stored = host.listRuns([sq1, sq2, sq3, sq4][i]!.addr, { limit: 10 });
      assert.ok(stored.some((r) => r.status === "error" && r.error && /timed out/i.test(r.error)));
    }
    assert.equal(runResults[4]!.status, "advised", "sq5 must complete once hung run slots release");

    // 2. Start 4 hung audit scans occupying ALL 4 global audit slots, then start sq5's audit.
    //    Within auditDeadlineMs (120 ms), all 4 hung audits MUST abort, release slots, record timeouts,
    //    and let sq5's audit complete!
    const auditStart = Date.now();
    const auditResults = await Promise.all([
      host.auditSquadron(sq1.addr),
      host.auditSquadron(sq2.addr),
      host.auditSquadron(sq3.addr),
      host.auditSquadron(sq4.addr),
      host.auditSquadron(sq5.addr),
    ]);
    const auditElapsed = Date.now() - auditStart;
    assert.ok(auditElapsed < 3_000, `4 hung audits + sq5 must finish promptly via auditDeadlineMs, took ${auditElapsed} ms`);
    assert.equal(host.budgetStatus().activeAudits, 0, "all 4 audit slots must be released after deadline timeout");
    assert.equal(sq5AuditCompleted, true, "sq5 audit must complete once hung audit slots release");
    assert.ok(auditResults[4] !== null);
    for (const s of [sq1, sq2, sq3, sq4]) {
      const stored = host.listRuns(s.addr, { limit: 10 });
      assert.ok(
        stored.some((r) => r.status === "error" && r.trigger.startsWith("audit.timeout") && r.error && /timed out/i.test(r.error)),
        `hung audit for ${s.addr} must record a timeout event in the append-only audit store`,
      );
    }

    // 3. Verify in-flight HTTP fetch AbortSignal inside createVerifiedExecuteSignatureLookup is genuinely aborted.
    let fetchAborted = false;
    const abortLookup = createVerifiedExecuteSignatureLookup({
      primaryRpcUrl: "http://rpc-a.test",
      secondaryRpcUrl: "http://rpc-b.test",
      rpc: { readVerified: async () => { throw new Error("unused"); } } as unknown as Pick<RpcClient, "readVerified">,
      fetcher: ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          fetchAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      })) as typeof fetch,
    });
    const abortCtrl = new AbortController();
    const pendingLookup = abortLookup.inspect(sq1.addr, "1", { signal: abortCtrl.signal });
    setTimeout(() => abortCtrl.abort(new Error("deadline")), 25);
    const abortedOutcome = await pendingLookup;
    assert.equal(fetchAborted, true, "in-flight executeSignature RPC fetch must genuinely abort on run deadline");
    assert.equal(abortedOutcome.status, "unfinished");

    // 4. Unhang sq1 and confirm its squadron slot is not wedged for future runs or audits.
    hangActive = false;
    const recoveredRun = await host.runNow(sq1.addr);
    assert.equal(recoveredRun.status, "advised");
    const recoveredAudit = await host.auditSquadron(sq1.addr);
    assert.ok(recoveredAudit !== null);
    await host.close();
  } finally {
    close();
  }
});

test("FIX-QA03C7 point 2: AgentHost checks allowedSquadrons FIRST across schedule, watcher triggers, auditor, briefing duty, policy and run methods", async () => {
  const root = tempDir("agt02-host-allowlist-");
  const { core, close } = makeCore(":memory:");
  try {
    const listedMs = Keypair.generate().publicKey.toBase58();
    const unlistedMs = Keypair.generate().publicKey.toBase58();
    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 21)) });
    // Even if an unlisted squadron already has a key on disk and an audit subscription, AgentHost must refuse/skip it first.
    keys.create(unlistedMs);

    let rpcCalls = 0;
    const failingRpc = new Proxy({}, {
      get: (_t, prop) => (..._args: unknown[]) => {
        rpcCalls++;
        throw new Error(`Unexpected RPC call ${String(prop)} for unlisted squadron`);
      },
    }) as unknown as RpcClient;

    const host = createAgentHost(core, {
      allowedSquadrons: [listedMs],
      rpc: failingRpc,
      auditRpc: failingRpc,
      keys,
      auditSquadrons: () => [unlistedMs],
      hasAuditSubscriber: (m) => m === unlistedMs,
      webOrigin: "https://treasury.example",
      now: () => NOW,
    });

    const isNotOffered = (error: unknown): boolean =>
      error instanceof HttpError && error.status === AGENT_NOT_OFFERED_STATUS && error.code === AGENT_NOT_OFFERED_CODE;

    assert.equal(host.isOffered(listedMs), true);
    assert.equal(host.isOffered(unlistedMs), false);

    // Every direct host method rejects unlistedMs immediately with 404 AGENT_NOT_OFFERED before touching RPC, DB, or slots.
    assert.throws(() => host.getPolicy(unlistedMs), isNotOffered);
    assert.throws(() => host.getActivePolicy(unlistedMs), isNotOffered);
    assert.throws(() => host.getPendingPolicy(unlistedMs), isNotOffered);
    assert.throws(() => host.listRuns(unlistedMs), isNotOffered);
    assert.throws(() => host.getRun(unlistedMs, "run-1"), isNotOffered);
    assert.throws(() => host.squadronBudgetStatus(unlistedMs), isNotOffered);
    await assert.rejects(() => host.getPendingPolicyState(unlistedMs), isNotOffered);
    await assert.rejects(() => host.putPolicy(unlistedMs, {}), isNotOffered);
    await assert.rejects(() => host.addPolicySignature(unlistedMs, {}), isNotOffered);
    await assert.rejects(() => host.getAgent(unlistedMs), isNotOffered);
    await assert.rejects(() => host.createAgent(unlistedMs, {}), isNotOffered);
    await assert.rejects(() => host.patchAgent(unlistedMs, { paused: true }), isNotOffered);
    await assert.rejects(() => host.listBriefings(unlistedMs), isNotOffered);
    await assert.rejects(() => host.latestBriefing(unlistedMs), isNotOffered);
    await assert.rejects(() => host.getBriefing(unlistedMs, "brief-1"), isNotOffered);
    await assert.rejects(() => host.runNow(unlistedMs), isNotOffered);
    await assert.rejects(() => host.auditSquadron(unlistedMs), isNotOffered);
    await assert.rejects(() => host.runBriefing(unlistedMs), isNotOffered);
    await assert.rejects(() => host.verifySquadron(unlistedMs), isNotOffered);
    await assert.rejects(() => host.start({ squadrons: [unlistedMs], intervalMs: 500 }), isNotOffered);

    // Schedule (`pollAll`) and watcher triggers completely ignore unlistedMs with zero RPC calls and zero budget spend.
    host.enqueueWatcherEvent({ kind: "watcher.proposal", multisig: unlistedMs, detail: "proposal:1" });
    host.enqueueWatcherEvent({ kind: "watcher.balance", multisig: unlistedMs, detail: "vault0" });
    assert.equal(await host.handleWatcherEvent({ kind: "watcher.proposal", multisig: unlistedMs }), null);
    assert.equal(await host.handleWatcherEvent({ kind: "watcher.balance", multisig: unlistedMs }), null);
    assert.deepEqual(await host.pollAll(), { squadrons: 0, proposed: 0, advised: 0, errors: [] });
    await host.drain();

    assert.equal(rpcCalls, 0, "unlisted squadrons must trigger zero RPC calls across every AgentHost entry point");
    assert.equal(host.squadronBudgetStatus(listedMs).used, 0, "listed squadron RPC share must stay completely untouched");
    await host.close();
  } finally {
    close();
  }
});

test("AG-26: per-listed-squadron run pool share isolates squadrons so one squadron's traffic cannot end another's run in error, and spending a squadron's share records 'budget spent, next window' and emits an alert", async () => {
  const root = tempDir("agt02-host-ag26-");
  const { core, close } = makeCore(":memory:");
  try {
    // 1. Verify default share calculation: pool (600) divided by listed count, with stated minimum 120.
    const sampleAddrs = Array.from({ length: 10 }, () => Keypair.generate().publicKey.toBase58());
    const dummyRpc = {} as RpcClient;
    for (const [count, expectedShare] of [[1, 600], [2, 300], [3, 200], [4, 150], [5, 120], [10, 120]] as const) {
      const h = createAgentHost(core, {
        allowedSquadrons: sampleAddrs.slice(0, count),
        rpc: dummyRpc,
        keys: null,
        now: () => NOW,
      });
      assert.equal(
        h.budgetStatus().squadronRpcShare,
        expectedShare,
        `expected share ${expectedShare} for ${count} listed squadrons (pool=${DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW}, min=${DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW})`,
      );
      await h.close();
    }

    // 2. End-to-end isolation on LiteSVM with two listed squadrons (sqA, sqB):
    //    Pool = 40, minShare = 20 -> sqA gets 20 calls/window and sqB gets its OWN 20 calls/window.
    const svm = makeSvm();
    const alice = makeWallet();
    const keys = new AgentKeyService({ dir: join(root, "keys"), secret: ServerSecret.fromBytes(Buffer.alloc(32, 26)) });
    const makeSquad = () => {
      const createKey = Keypair.generate();
      const [msPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
      const addr = msPda.toBase58();
      const issued = keys.create(addr);
      const squad = setupMultisig(svm, {
        member: alice.keypair,
        createKey,
        threshold: 1,
        timeLock: 0,
        members: [
          { key: alice.keypair.publicKey, permissions: multisig.types.Permissions.all() },
          { key: new PublicKey(issued.key.address), permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
        ],
      });
      svm.airdrop(new PublicKey(issued.key.address), 1_000_000_000n);
      svm.airdrop(squad.vaultPda, 1_000_000_000n);
      return { addr, squad, agentKey: issued.key.address, vault: squad.vaultPda.toBase58() };
    };
    const sqA = makeSquad();
    const sqB = makeSquad();
    const rpcHarness = makeLocalRpc(svm);

    let now = NOW;
    const alerts: Array<{ type: string; multisig: Address; eventId: string; severity?: string; body?: string }> = [];
    const host = createAgentHost(core, {
      allowedSquadrons: [sqA.addr, sqB.addr],
      rpc: rpcHarness.rpc,
      keys,
      hostRpcCallBudgetPerWindow: 40,
      minSquadronRpcSharePerWindow: 20,
      hostRpcBudgetWindowMs: 60_000,
      runRpcCallBudget: 20,
      minRunIntervalMs: 0,
      now: () => now,
      publishNotification: (event) => { alerts.push(event); return true; },
      source: {
        snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [m === sqA.addr ? sqA.agentKey : sqB.agentKey] }),
        balances: async (snap) => thinBalances(snap.multisig === sqA.addr ? sqA.vault : sqB.vault),
        positions: async () => [],
      },
      coingecko: makeCoinGecko(() => now),
      swap: swapPlanner,
    });

    assert.equal(host.squadronBudgetStatus(sqA.addr).max, 20);
    assert.equal(host.squadronBudgetStatus(sqB.addr).max, 20);

    const polA = await signPolicy(sqA.addr, alice, { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } });
    const polB = await signPolicy(sqB.addr, alice, { agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "alert"] } });
    await host.putPolicy(sqA.addr, polA, { principal: alice.address });
    await host.putPolicy(sqB.addr, polB, { principal: alice.address });

    // sqA runs repeatedly until its 20-call window share is completely spent.
    let budgetSpentRun = null;
    for (let i = 0; i < 10; i++) {
      const r = await host.runNow(sqA.addr);
      if (r.status === "error" && /budget spent, next window/i.test(r.error ?? "")) {
        budgetSpentRun = r;
        break;
      }
    }
    assert.ok(budgetSpentRun !== null, "sqA must record a 'budget spent, next window' run once its share is spent");
    assert.match(budgetSpentRun!.error ?? "", /budget spent, next window/i);
    assert.equal(host.squadronBudgetStatus(sqA.addr).remaining < 4, true);

    // Members see "budget spent, next window" in the run list AND a non-silent alert was emitted!
    const runsA = host.listRuns(sqA.addr);
    assert.ok(runsA.some((r) => r.runId === budgetSpentRun!.runId && /budget spent, next window/i.test(r.error ?? "")));
    const budgetAlerts = alerts.filter((a) => a.multisig === sqA.addr && a.eventId.startsWith("agent-budget-spent:"));
    assert.equal(budgetAlerts.length, 1, "spending a squadron's share must emit a non-silent alert");
    assert.equal(budgetAlerts[0]!.type, "policy.breach");
    assert.equal(budgetAlerts[0]!.severity, "warn");
    assert.match(budgetAlerts[0]!.body ?? "", /budget spent, next window/i);

    // CRITICAL AG-26 INVARIANT: sqB's 20-call share is 100% UNTOUCHED and its run succeeds cleanly (proposes #1)!
    assert.equal(host.squadronBudgetStatus(sqB.addr).used, 0);
    assert.equal(host.squadronBudgetStatus(sqB.addr).remaining, 20);
    const runB = await host.runNow(sqB.addr);
    assert.equal(runB.status, "proposed", "sqA exhausting its share must NOT end sqB's run in error");
    assert.equal(runB.proposal?.index, "1");

    // Advancing to the next window resets sqA's share so sqA runs cleanly again.
    now += 60_000;
    assert.equal(host.squadronBudgetStatus(sqA.addr).remaining, 20);
    const recoveredA = await host.runNow(sqA.addr);
    assert.equal(recoveredA.status, "advised");
    await host.close();
  } finally {
    close();
  }
});

test("AG-24 & AG-27 (ported round-6 reviewer proofs): 1,000-tx spam finishes incrementally, stale ALT spam stays bounded, and transient secondary null or ALT failure returns unfinished (never not-found) and recovers on retry", async () => {
  const ms = Keypair.generate().publicKey.toBase58();
  const idx = 9n;
  const prop = proposalPda(ms, idx);
  const txp = transactionPda(ms, idx);
  const member = Keypair.generate();
  const outsider = Keypair.generate();
  const disc = (n: string) => createHash("sha256").update(`global:${n}`).digest().subarray(0, 8);

  const signed = (payer: Keypair, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[] = []) => {
    const msg = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: ixs,
    }).compileToV0Message(alts);
    const tx = new VersionedTransaction(msg);
    tx.sign([payer]);
    return { sig: encodeBase58(tx.signatures[0]!) as Sig, b64: Buffer.from(tx.serialize()).toString("base64") };
  };

  const realExec = signed(member, [new TransactionInstruction({
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(ms), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(prop), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(txp), isSigner: false, isWritable: false },
      { pubkey: member.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.from(disc("vault_transaction_execute")),
  })]);
  const closeTx = signed(outsider, [new TransactionInstruction({
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(ms), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(prop), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(txp), isSigner: false, isWritable: true },
    ],
    data: Buffer.from(disc("vault_transaction_accounts_close")),
  })]);
  const makeSpam = () => signed(outsider, [new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [
      { pubkey: outsider.publicKey, isSigner: true, isWritable: true },
      { pubkey: new PublicKey(prop), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(txp), isSigner: false, isWritable: false },
    ],
    data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
  })]);

  const makeHarness = (
    list: { signature: Sig; slot: number }[],
    txs: Map<Sig, { slot: number; b64: string }>,
    opts: {
      primaryMissing?: Set<Sig>;
      secondaryMissing?: Set<Sig>;
      altAccounts?: Map<Address, AddressLookupTableAccount>;
      altFails?: { active: boolean };
    } = {},
  ) => {
    const stats = { calls: 0, getTx: new Map<string, number>(), pages: 0, alt: 0 };
    const fetcher = (async (input: unknown, init?: { body?: string }) => {
      const sec = String(input).includes("rpc-b");
      const body = JSON.parse(String(init?.body ?? "{}"));
      stats.calls++;
      if (body.method === "getSignaturesForAddress") {
        stats.pages++;
        const cfg = body.params[1] ?? {};
        let start = 0;
        if (cfg.before) {
          const i = list.findIndex((x) => x.signature === cfg.before);
          start = i >= 0 ? i + 1 : list.length;
        }
        let slice = list.slice(start);
        if (cfg.until) {
          const u = slice.findIndex((x) => x.signature === cfg.until);
          if (u >= 0) slice = slice.slice(0, u);
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: slice.slice(0, cfg.limit ?? 25).map((x) => ({ ...x, err: null, confirmationStatus: "finalized" })),
        });
      }
      const sig = body.params[0] as Sig;
      const k = `${sec ? "s" : "p"}:${sig}`;
      stats.getTx.set(k, (stats.getTx.get(k) ?? 0) + 1);
      const f = txs.get(sig);
      if (!f || (!sec && opts.primaryMissing?.has(sig)) || (sec && opts.secondaryMissing?.has(sig))) {
        return Response.json({ jsonrpc: "2.0", id: 1, result: null });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { slot: f.slot, meta: { err: null }, transaction: [f.b64, "base64"] },
      });
    }) as typeof fetch;

    const lookup = createVerifiedExecuteSignatureLookup({
      primaryRpcUrl: "http://rpc-a.test",
      secondaryRpcUrl: "http://rpc-b.test",
      rpc: {
        readVerified: async (addresses: Address[]) => {
          stats.alt++;
          if (opts.altFails?.active) throw new Error("one endpoint down");
          const accounts: (AccountInfo | null)[] = addresses.map((a) => {
            const alt = opts.altAccounts?.get(a);
            if (!alt) return null;
            const raw = Buffer.alloc(56 + alt.state.addresses.length * 32);
            raw.writeUInt32LE(1, 0);
            raw.writeBigUInt64LE(alt.state.deactivationSlot, 4);
            raw.writeBigUInt64LE(BigInt(alt.state.lastExtendedSlot), 12);
            raw.writeUInt8(alt.state.lastExtendedSlotStartIndex, 20);
            raw.writeUInt8(0, 21);
            alt.state.addresses.forEach((pk, i) => pk.toBuffer().copy(raw, 56 + i * 32));
            return {
              address: a,
              owner: "AddressLookupTab1e1111111111111111111111111",
              lamports: "1000000",
              executable: false,
              dataB64: raw.toString("base64"),
              slot: 5000,
            };
          });
          const receipts = accounts.flatMap((a) =>
            a
              ? [{
                  address: a.address,
                  slot: a.slot,
                  dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex"),
                }]
              : [],
          );
          return { accounts, read: { accounts: receipts, endpoints: ["http://rpc-a.test", "http://rpc-b.test"], match: true } };
        },
      } as never,
      fetcher,
    });
    return { lookup, stats };
  };

  // Case 1 (AG-24.1 ported): 1,000 spam on both PDAs, 5 consecutive runs <= 60 calls each, no rescans, finds execute on run 41.
  {
    const txs = new Map<Sig, { slot: number; b64: string }>();
    const list: { signature: Sig; slot: number }[] = [];
    let slot = 5000;
    list.push({ signature: closeTx.sig, slot });
    txs.set(closeTx.sig, { slot, b64: closeTx.b64 });
    for (let i = 0; i < 1000; i++) {
      slot--;
      const s = makeSpam();
      list.push({ signature: s.sig, slot });
      txs.set(s.sig, { slot, b64: s.b64 });
    }
    slot--;
    list.push({ signature: realExec.sig, slot });
    txs.set(realExec.sig, { slot, b64: realExec.b64 });
    const h = makeHarness(list, txs);
    let cursor: ExecuteLookupCursor | undefined;
    for (let run = 0; run < 5; run++) {
      const before = h.stats.calls;
      const out = await h.lookup.inspect(ms, "9", {
        minSlot: 3000,
        budget: createLookupRunBudget(60),
        maxSignatures: 50,
        isStale: false,
        executeSigners: [member.publicKey.toBase58()],
        voteSigners: [member.publicKey.toBase58()],
        ...(cursor ? { cursor } : {}),
      });
      assert.ok(h.stats.calls - before <= 60);
      assert.equal(out.status, "unfinished");
      assert.notEqual(out.transientError, true);
      cursor = out.cursor;
    }
    for (const [k, n] of h.stats.getTx) assert.equal(n, 1, `rescanned ${k}`);
    let runs = 5;
    let finalOut = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
      ...(cursor ? { cursor } : {}),
    });
    runs++;
    while (finalOut.status === "unfinished" && runs < 200) {
      cursor = finalOut.cursor;
      finalOut = await h.lookup.inspect(ms, "9", {
        minSlot: 3000,
        budget: createLookupRunBudget(60),
        maxSignatures: 50,
        isStale: false,
        executeSigners: [member.publicKey.toBase58()],
        voteSigners: [member.publicKey.toBase58()],
        cursor,
      });
      runs++;
    }
    assert.equal(finalOut.status, "executed");
    if (finalOut.status === "executed") assert.equal(finalOut.executeSig, realExec.sig);
  }

  // Case 2 (AG-24.5 ported): stale proposal with ALT-carried Squads ix in spam stays within <= 60 calls per run.
  {
    const altKey = Keypair.generate().publicKey;
    const own = Keypair.generate().publicKey;
    const alt = new AddressLookupTableAccount({
      key: altKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        authority: undefined,
        addresses: [own, Keypair.generate().publicKey, Keypair.generate().publicKey],
      },
    });
    const mkAltSpam = () => signed(outsider, [
      new TransactionInstruction({
        programId: new PublicKey(SQUADS_PROGRAM_ID),
        keys: [
          { pubkey: own, isSigner: false, isWritable: false },
          { pubkey: alt.state.addresses[1]!, isSigner: false, isWritable: true },
          { pubkey: alt.state.addresses[2]!, isSigner: false, isWritable: false },
          { pubkey: outsider.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from(disc("vault_transaction_execute")),
      }),
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: outsider.publicKey, isSigner: true, isWritable: true },
          { pubkey: new PublicKey(prop), isSigner: false, isWritable: false },
        ],
        data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
      }),
    ], [alt]);
    const txs = new Map<Sig, { slot: number; b64: string }>();
    const list: { signature: Sig; slot: number }[] = [];
    let slot = 5000;
    for (let i = 0; i < 100; i++) {
      const s = mkAltSpam();
      list.push({ signature: s.sig, slot });
      txs.set(s.sig, { slot, b64: s.b64 });
      slot--;
    }
    const h = makeHarness(list, txs, { altAccounts: new Map([[altKey.toBase58(), alt]]) });
    const out = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: true,
    });
    assert.ok(h.stats.calls <= 60);
    assert.equal(out.status, "unfinished");
    assert.notEqual(out.transientError, true);
  }

  // Case 3a (AG-27 ported proof, defect GONE): transient secondary `result: null` on the real execute MUST return
  // `unfinished` with `transientError: true` and cursor strictly BEFORE `realExec.sig`, then recover to `executed`!
  {
    const txs = new Map<Sig, { slot: number; b64: string }>([
      [closeTx.sig, { slot: 5000, b64: closeTx.b64 }],
      [realExec.sig, { slot: 4999, b64: realExec.b64 }],
    ]);
    const list = [{ signature: closeTx.sig, slot: 5000 }, { signature: realExec.sig, slot: 4999 }];
    const missingSet = new Set<Sig>([realExec.sig]);
    const h = makeHarness(list, txs, { secondaryMissing: missingSet });

    const out1 = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
    });
    assert.equal(out1.status, "unfinished", "transient secondary null on real execute must return unfinished, never not-found");
    assert.equal(out1.transientError, true);
    assert.equal(out1.cursor.proposal.primaryBefore, closeTx.sig, "cursor must stop strictly before realExec");
    assert.equal(out1.cursor.proposal.primaryDone, false);

    // Next run: secondary recovers -> cursor resumes right at realExec and verifies `executed`!
    missingSet.delete(realExec.sig);
    const out2 = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
      cursor: out1.cursor,
    });
    assert.equal(out2.status, "executed");
    if (out2.status === "executed") assert.equal(out2.executeSig, realExec.sig);

    // Mirror case: primary returns `result: null` while secondary has `realExec` -> ALSO unfinished + recovers!
    const primaryMissingSet = new Set<Sig>([realExec.sig]);
    const hMirror = makeHarness(list, txs, { primaryMissing: primaryMissingSet });
    const outM1 = await hMirror.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
    });
    assert.equal(outM1.status, "unfinished", "transient primary null while secondary has tx must return unfinished");
    assert.equal(outM1.transientError, true);
    primaryMissingSet.delete(realExec.sig);
    const outM2 = await hMirror.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
      cursor: outM1.cursor,
    });
    assert.equal(outM2.status, "executed");
    if (outM2.status === "executed") assert.equal(outM2.executeSig, realExec.sig);
  }

  // Case 3b (AG-27 ALT readVerified failure): transient ALT read failure on an ALT-bearing real execute MUST return
  // `unfinished` with `transientError: true` and cursor before `realExecAlt.sig`, then recover to `executed`!
  {
    const altKey = Keypair.generate().publicKey;
    const alt = new AddressLookupTableAccount({
      key: altKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        authority: undefined,
        addresses: [new PublicKey(ms), new PublicKey(prop), new PublicKey(txp)],
      },
    });
    const realExecAlt = signed(member, [new TransactionInstruction({
      programId: new PublicKey(SQUADS_PROGRAM_ID),
      keys: [
        { pubkey: new PublicKey(ms), isSigner: false, isWritable: false },
        { pubkey: new PublicKey(prop), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(txp), isSigner: false, isWritable: false },
        { pubkey: member.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from(disc("vault_transaction_execute")),
    })], [alt]);
    const txs = new Map<Sig, { slot: number; b64: string }>([
      [closeTx.sig, { slot: 5000, b64: closeTx.b64 }],
      [realExecAlt.sig, { slot: 4999, b64: realExecAlt.b64 }],
    ]);
    const list = [{ signature: closeTx.sig, slot: 5000 }, { signature: realExecAlt.sig, slot: 4999 }];
    const altFails = { active: true };
    const h = makeHarness(list, txs, { altAccounts: new Map([[altKey.toBase58(), alt]]), altFails });

    const out1 = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
    });
    assert.equal(out1.status, "unfinished", "transient ALT readVerified failure must return unfinished, never not-found");
    assert.equal(out1.transientError, true);
    assert.equal(out1.cursor.proposal.primaryBefore, closeTx.sig);

    altFails.active = false;
    const out2 = await h.lookup.inspect(ms, "9", {
      minSlot: 3000,
      budget: createLookupRunBudget(60),
      maxSignatures: 50,
      isStale: false,
      executeSigners: [member.publicKey.toBase58()],
      voteSigners: [member.publicKey.toBase58()],
      cursor: out1.cursor,
    });
    assert.equal(out2.status, "executed");
    if (out2.status === "executed") assert.equal(out2.executeSig, realExecAlt.sig);
  }
});
test("readiness verifies two endpoints and never presents an unavailable balance as zero", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const svm = makeSvm();
  const member = makeWallet();
  const agent = makeWallet();
  const squad = setupMultisig(svm, {
    member: member.keypair, threshold: 1, timeLock: 0,
    members: [
      { key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: agent.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  const address = squad.multisigPda.toBase58();
  const key = { multisig: address, address: agent.address, origin: "generated" as const, paused: false, createdAt: NOW, updatedAt: NOW };
  let mode = "current";
  let calls = 0;
  const { rpc } = makeLocalRpc(svm);
  const host = createAgentHost(core, {
    rpc: {
      ...rpc,
      async readVerified(addresses, options) {
        calls++;
        const verified = await rpc.readVerified(addresses, options);
        if (mode === "disagreement") verified.read.match = false;
        return verified;
      },
      async getAccount(account, options) {
        calls++;
        if (mode === "unavailable") throw new Error("RPC temporarily offline");
        if (mode === "misdirected") return rpc.getAccount(address);
        if (mode === "concurrent pause") key.paused = true;
        return rpc.getAccount(account, options);
      },
    },
    now: () => NOW,
    allowedSquadrons: [address],
    keys: {
      list: () => [key], get: () => ({ ...key }), create: () => assert.fail("already issued"),
      setPaused: (_, paused) => ({ ...key, paused }), pause: () => assert.fail(), resume: () => assert.fail(),
      signProposal: () => assert.fail("read-only status"),
    },
  });
  const initial = await host.getAgent(address);
  assert.equal(initial?.state, "active");
  assert.equal(initial?.rentLamports, "0");
  assert.equal(initial?.mode, "rule");
  assert.equal(initial?.provider, "none");
  svm.airdrop(agent.keypair.publicKey, 150_000_000n);
  assert.equal((await host.getAgent(address))?.rentLamports, "150000000");
  for (mode of ["misdirected", "disagreement", "unavailable"]) {
    await assert.rejects(host.getAgent(address), (error: unknown) =>
      error instanceof HttpError && error.status === 503 && error.code === "SQUADRON_UNAVAILABLE");
  }
  mode = "concurrent pause";
  assert.equal((await host.getAgent(address))?.state, "paused");
  key.paused = false;
  calls = 0;
  assert.equal((await host.patchAgent(address, { paused: true })).state, "paused");
  assert.equal(calls, 0);
});

test("readiness checks zero and duplicate token rows and the oldest venue source clock", async () => {
  const svm = makeSvm();
  const member = makeWallet();
  const squad = setupMultisig(svm, {
    member: member.keypair, threshold: 1, timeLock: 0,
    members: [{ key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() }],
  });
  const { rpc } = makeLocalRpc(svm);
  const address = squad.multisigPda.toBase58();
  const snapshot = await loadSquadron(rpc, address);
  const account = makeWallet().address;
  const tokenProgram = makeWallet().address;
  const zero = { value: "0", observedAt: NOW - 300, source: "chain" as const, stale: false };
  let scenario = "current";
  const source = createAgentTreasurySource({
    ...rpc,
    getSolBalance: async () => ({ ...zero, value: "1234567", observedAt: NOW - 5 }),
    getTokenBalances: async owner => {
      const row = { owner, mint: USDC_MINT, tokenProgram, account, amount: { ...zero, stale: scenario === "stale" } };
      return scenario === "duplicate" ? [row, row] : [row];
    },
  }, {
    now: () => NOW,
    venues: [{
      positions() { return assert.fail("must retain evidence"); },
      positionsWithEvidence: async () => ({
        positions: [], observedAt: NOW, sourceAt: scenario === "old mark" ? NOW - 60_001 : NOW - 500,
      }),
    }],
  });
  assert.equal((await source.balancesWithEvidence!(snapshot)).observedAt, NOW - 300);
  assert.equal((await source.positionsWithEvidence!(snapshot)).observedAt, NOW - 500);
  scenario = "duplicate";
  await assert.rejects(source.balances(snapshot), /token account/i);
  scenario = "stale";
  await assert.rejects(source.balances(snapshot), /invalid treasury evidence/i);
  scenario = "old mark";
  await assert.rejects(source.positions(snapshot), /invalid treasury evidence/i);
  assert.ok(createConfiguredPerpsVenues().some(v => v.id === "jupiter" && "positionsWithEvidence" in v));
  assert.ok(!createConfiguredPerpsVenues().some(v => v.id === "phoenix"));
});

test("host briefing includes verified margin from an operator-named vault without a new trading venue", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const { rpc, multisig, calls } = historyRpc(0n, []);
  const owner = vaultPda(multisig, 255);
  const address = phoenixTraderAddress(owner, 0, 0);
  const extra = makeChainCtx({ vault: owner, trader: makeTraderAccount({
    address, authority: owner, collateralQuoteLots: 50_000_000n,
  }) });
  const original = rpc.readVerified.bind(rpc);
  let observed = 0;
  rpc.readVerified = (keys, options) => {
    if (!keys.includes(address)) return original(keys, options);
    observed++;
    assert.equal(options?.minContextSlot, 100);
    return extra.rpc.readVerified(keys);
  };
  rpc.getSolBalance = async () => ({ source: "chain", observedAt: NOW, value: "0", stale: false });
  rpc.getTokenBalances = async () => [];
  const venues = createConfiguredPerpsVenues().map(venue => ({
    ...venue, positions: async () => [], positionsWithEvidence: async () => ({ positions: [], observedAt: NOW }),
  }));
  const host = createAgentHost(core, {
    rpc, now: () => NOW, keys: null, allowedSquadrons: [multisig], venues, readVaultIndexes: [255, 255],
  });
  host.store.saveProfile(multisig, { duties: ["briefing"], updatedAt: NOW });
  await host.pollAll();
  const stored = await host.briefingStore.latest(multisig);
  assert.equal(stored?.briefing.nav.navUsd, "50.00");
  assert.deepEqual(stored?.baseline.positions, []);
  assert.equal(observed, 1);
  assert.equal(calls.forbidden, 0);
  await host.close();
});

for (const count of [49, 50, 51, 1001]) {
  test("default scheduled briefing preserves the older approval at " + count + " retained records", async t => {
    const { core, close } = makeCore(":memory:");
    t.after(close);
    const { rpc, multisig, reads, calls } = historyRpc(BigInt(count), retainedRows(count));
    const host = createAgentHost(core, {
      rpc, now: () => NOW, keys: null, allowedSquadrons: [multisig],
      source: { snapshot: m => loadSquadron(rpc, m), balances: async () => [], positions: async () => [] },
    });
    host.store.saveProfile(multisig, { duties: ["briefing"], updatedAt: NOW });
    await host.pollAll();
    const stored = await host.briefingStore.latest(multisig);
    assert.deepEqual(stored?.briefing.pending.map(p => [p.transactionIndex, p.status]), [["1", "approved"]]);
    assert.match(stored?.briefing.summary?.text ?? "", /proposal #1 is approved/i);
    assert.equal(stored?.baseline.proposals?.length, Math.min(count, 51));
    assert.equal((await host.listBriefings(multisig)).length, 1);
    assert.deepEqual(calls, { listings: 0, forbidden: 0 });
    assert.ok(reads.every(r => r.options?.minContextSlot === 100));
    assert.equal(reads.length, Math.ceil(count / 100) + 4);
    if (count > 51) assert.ok(!reads.some(r => r.keys.includes(transactionPda(multisig, 2n))));
  });
}

test("default briefing never persists interrupted, mismatched, unbounded or timed-out pending totals", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const { rpc, multisig, calls } = historyRpc(1050n, [[1n, "approved"]]);
  let now = NOW;
  const original = rpc.readVerified.bind(rpc);
  const host = createAgentHost(core, {
    rpc, now: () => now, keys: null, allowedSquadrons: [multisig],
    source: { snapshot: m => loadSquadron(rpc, m), balances: async () => [], positions: async () => [] },
  });
  host.store.saveProfile(multisig, { duties: ["briefing"], updatedAt: now });
  const first = await host.runBriefing(multisig);
  assert.equal(first.briefing?.pending[0]?.transactionIndex, "1");
  const previous = await host.briefingStore.latest(multisig);
  const getAccount = rpc.getAccount.bind(rpc);
  for (const scenario of ["interrupted", "mismatched", "unbounded", "timed out"]) {
    now += 86_400_000;
    let page = 0;
    const large = historyRpc(10001n, []);
    rpc.getAccount = scenario === "unbounded" ? large.rpc.getAccount : getAccount;
    rpc.readVerified = async (keys, options) => {
      if (scenario === "unbounded") return large.rpc.readVerified(keys, options);
      if (keys[0] !== multisig && ++page === 2) {
        if (scenario === "interrupted") throw new Error("RPC refused the second page");
        if (scenario === "timed out") throw new DOMException("Read timed out", "TimeoutError");
        const result = await original(keys, options);
        result.read.match = false;
        return result;
      }
      return original(keys, options);
    };
    const failed = await host.runBriefing(multisig);
    assert.equal(failed.briefing, null, scenario);
    assert.equal(failed.sections[3]?.status, "missing");
    assert.equal(failed.sections[3]?.emptyText, undefined);
    assert.match(failed.summary.text, /pending proposals are unavailable/i);
    assert.deepEqual(await host.briefingStore.latest(multisig), previous);
    assert.equal((await host.listBriefings(multisig)).length, 1);
  }
  rpc.readVerified = original;
  rpc.getAccount = getAccount;
  await host.pollAll();
  assert.equal((await host.listBriefings(multisig)).length, 2);
  assert.deepEqual(calls, { listings: 0, forbidden: 0 });
});

test("a stalled scheduled history is cancelled, drains and can retry without an empty baseline", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const { rpc, multisig } = historyRpc(2n, [[1n, "approved"]]);
  let now = NOW;
  const host = createAgentHost(core, {
    rpc, now: () => now, keys: null, allowedSquadrons: [multisig], pollSquadronTimeoutMs: 120,
    source: { snapshot: m => loadSquadron(rpc, m), balances: async () => [], positions: async () => [] },
  });
  host.store.saveProfile(multisig, { duties: ["briefing"], updatedAt: now });
  const original = rpc.readVerified.bind(rpc);
  let observed: AbortSignal | undefined;
  rpc.readVerified = async (keys, options) => {
    if (keys[0] === multisig) return original(keys, options);
    observed = (options as { signal: AbortSignal }).signal;
    return new Promise(() => {});
  };
  // The production poll timer is intentionally unref'ed.
  const guard = setTimeout(() => {}, 2000);
  try {
    await host.pollAll();
    await host.drain();
  } finally { clearTimeout(guard); }
  assert.equal(observed?.aborted, true);
  assert.equal(await host.latestBriefing(multisig), null);
  rpc.readVerified = original;
  now += 60_000;
  await host.pollAll();
  assert.deepEqual((await host.latestBriefing(multisig))?.pending.map(p => p.transactionIndex), ["1"]);
});

test("a coalesced watcher burst rechecks up to four older approvals without replaying alerts", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const { rpc, multisig, calls } = historyRpc(55n, retainedRows(55, 5));
  const deliveries: string[] = [];
  let now = NOW;
  const host = createAgentHost(core, {
    rpc, now: () => now, keys: null, allowedSquadrons: [multisig], webOrigin: "https://app.opensquadron.com",
    source: { snapshot: m => loadSquadron(rpc, m), balances: async () => [], positions: async () => [] },
    auditNotify: n => { deliveries.push(n.index); },
  });
  host.store.saveProfile(multisig, { duties: ["audit"], updatedAt: now });
  for (let i = 25; i >= 1; --i) {
    host.enqueueWatcherEvent({ kind: "watcher.proposal", multisig, detail: "proposal:" + i });
  }
  await host.drain();
  assert.deepEqual(deliveries, ["1", "2", "3", "4"]);
  assert.ok(calls.listings <= 2);
  // A fifth event inside the minimum interval can be picked up by the next scheduled turn.
  await host.handleWatcherEvent({ kind: "watcher.proposal", multisig, detail: "proposal:5" });
  await host.handleWatcherEvent({ kind: "watcher.proposal", multisig, detail: "proposal:2" });
  now += 60_000;
  await host.pollAll();
  await host.drain();
  assert.deepEqual(deliveries, ["1", "2", "3", "4", "5"]);
  assert.equal(calls.forbidden, 0);
});

test("readiness retries an unavailable scheduled briefing using keyless prices, then respects daily cadence", async t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const svm = makeSvm();
  const member = makeWallet();
  const squad = setupMultisig(svm, {
    member: member.keypair, threshold: 1, timeLock: 0,
    members: [{ key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() }],
  });
  const { rpc, sent } = makeLocalRpc(svm);
  const address = squad.multisigPda.toBase58();
  let now = NOW;
  let calls = 0;
  const market: MarketData = {
    id: "keyless",
    prices: async () => {
      calls++;
      if (calls === 1) throw new Error("rate limit");
      return { SOL: { source: "pyth", value: "123.45", observedAt: now, stale: false } };
    },
    history: async () => [], pools: async () => [], tokenInfo: async () => ({ flags: [] }),
  };
  const host = createAgentHost(core, {
    rpc, now: () => now, keys: null, market, allowedSquadrons: [address],
    source: {
      snapshot: async m => loadSquadron(rpc, m),
      balances: async () => [{
        holder: "vault", vaultIndex: 0, owner: squad.vaultPda.toBase58(), asset: { mint: "SOL", decimals: 9 }, amount: "2000000000",
      }],
      positions: async () => [],
    },
    briefingProposals: async () => [],
  });
  host.store.saveProfile(address, { duties: ["briefing"], updatedAt: now });
  await host.pollAll();
  assert.equal(await host.latestBriefing(address), null);
  now += 59_999;
  await host.pollAll();
  assert.equal(calls, 1);
  now++;
  await host.pollAll();
  const daily = await host.latestBriefing(address);
  assert.equal(daily?.nav.navUsd, "246.90");
  assert.deepEqual(daily?.nav.priceSources, ["pyth", "chain"]);
  assert.match(daily?.summary?.text ?? "", /policy checks are unavailable/i);
  now += 60_000;
  await host.pollAll();
  assert.equal(calls, 2);
  assert.equal((await host.listBriefings(address)).length, 1);
  assert.equal(sent.length, 0);
});
test("readiness maps a proposal to one exact local run and refuses conflicts", t => {
  const { core, close } = makeCore(":memory:");
  t.after(close);
  const first = AgentRunRecordSchema.parse(runFixture);
  const address = first.multisig;
  const second = makeWallet().address;
  const host = createAgentHost(core, {
    allowedSquadrons: [address, second], rpc: makeLocalRpc(makeSvm()).rpc, keys: null, now: () => NOW,
  });
  const index = "18446744073709551615";
  const record = { ...first, proposal: { ...first.proposal!, index } };
  host.store.appendRun({ kind: "run", resolution: "proposed", record });
  assert.deepEqual(host.getRunForProposal(address, index), record);
  assert.equal(host.getRunForProposal(second, index), null);
  assert.equal(host.getRunForProposal(address, "18446744073709551614"), null);
  assert.equal(host.getRunForProposal(address, "1.8446744073709552e19"), null);
  assert.throws(() => host.getRunForProposal(makeWallet().address, index),
    (error: unknown) => error instanceof HttpError && error.code === AGENT_NOT_OFFERED_CODE);
  host.store.appendRun({ kind: "run", resolution: "proposed", record: { ...record, runId: "another-run" } });
  assert.equal(host.getRunForProposal(address, index), null);
});

/** A file-backed key plus SQLite profile, isolated from all external services. */
function lifecycleFixture(role: "propose" | "elevated" | "absent" = "propose") {
  const root = tempDir("agent-lifecycle-");
  const db = join(root, "host.sqlite");
  const secret = ServerSecret.fromBytes(randomBytes(32));
  const openKeys = () => new AgentKeyService({ dir: join(root, "keys"), secret, now: () => NOW });
  const keys = openKeys();
  const svm = makeSvm();
  const member = makeWallet();
  const createKey = Keypair.generate();
  const address = multisig.getMultisigPda({ createKey: createKey.publicKey })[0].toBase58();
  const agent = keys.create(address).key;
  setupMultisig(svm, {
    member: member.keypair, createKey,
    members: [
      { key: member.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      ...(role === "absent" ? [] : [{
        key: new PublicKey(agent.address),
        permissions: role === "elevated" ? multisig.types.Permissions.all()
          : multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]),
      }]),
    ],
  });
  const { rpc } = makeLocalRpc(svm);
  const open = () => {
    const { core, close } = makeCore(db);
    const host = createAgentHost(core, { keys, rpc, allowedSquadrons: [address], now: () => NOW });
    return { host, async close() { await host.close(); close(); } };
  };
  return { open, openKeys, keys, rpc, member, address };
}

const refusal = (code: string) => (e: unknown) => e instanceof HttpError && e.code === code;

test("lifecycle verifies before writing a profile or resuming. Pure pause remains local and durable", async t => {
  const { open, openKeys, rpc, keys, address } = lifecycleFixture();
  const first = open();
  const { host } = first;
  const original = host.store.saveProfile(address, { label: "Desk", duties: ["audit"], updatedAt: NOW - 1 });
  let checks = 0;
  const balance = rpc.getAccount;
  rpc.getAccount = async () => { checks++; throw new Error("Offline"); };
  await assert.rejects(host.patchAgent(address, { paused: true, duties: [] }), refusal("SQUADRON_UNAVAILABLE"));
  assert.equal(keys.get(address)?.paused, false);
  const beforePause = checks;
  assert.equal((await host.patchAgent(address, { paused: true })).state, "paused");
  assert.equal(checks, beforePause);
  for (const patch of [{ paused: false }, { duties: ["briefing"] }, { paused: false, duties: [] }] satisfies AgentPatch[]) {
    await assert.rejects(host.patchAgent(address, patch), refusal("SQUADRON_UNAVAILABLE"));
    assert.equal(keys.get(address)?.paused, true);
    assert.deepEqual(host.store.getProfile(address), original);
  }
  rpc.getAccount = balance;
  // Empty requests and same-duty requests verify readiness without changing timestamps.
  for (const patch of [{}, { runNow: false }, { duties: ["audit", "audit"] }] satisfies AgentPatch[]) {
    const current = await host.patchAgent(address, patch);
    assert.equal(current.state, "paused");
    assert.deepEqual(current.duties, ["audit"]);
    assert.deepEqual(host.store.getProfile(address), original);
  }
  await first.close();
  assert.ok(openKeys().get(address)?.paused);
  const second = open();
  t.after(second.close);
  assert.deepEqual(second.host.store.getProfile(address), original);
  const updated = await second.host.patchAgent(address, { paused: false, duties: ["briefing"] });
  assert.equal(updated.state, "active");
  assert.equal(updated.label, "Desk");
  assert.deepEqual(updated.duties, ["briefing"]);
  assert.equal(openKeys().get(address)?.paused, false);
  assert.deepEqual(second.host.store.getProfile(address)?.duties, ["briefing"]);
});

test("lifecycle repeated pause supersedes a resume already checking the balance", async t => {
  const { open, keys, rpc, address } = lifecycleFixture();
  const { host, close } = open();
  t.after(close);
  keys.pause(address);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const balance = rpc.getAccount;
  rpc.getAccount = async (...args) => { started.resolve(); await release.promise; return balance(...args); };
  const resume = host.patchAgent(address, { paused: false, duties: ["audit"] });
  await Promise.race([started.promise, resume]);
  await assert.rejects(host.patchAgent(address, { paused: false }), refusal("AGENT_BUSY"));
  const stopped = await host.patchAgent(address, { paused: true });
  assert.equal(stopped.state, "paused");
  release.resolve();
  await assert.rejects(resume, refusal("AGENT_CHANGED"));
  assert.equal(keys.get(address)?.paused, true);
  assert.equal(host.store.getProfile(address), null);
});

for (const role of ["elevated", "absent"] as const) {
  test(`lifecycle ${role} key can lose duties, never resume or add duties`, async t => {
    const { open, keys, address } = lifecycleFixture(role);
    const { host, close } = open();
    t.after(close);
    const original = await host.patchAgent(address, { duties: ["briefing"] });
    assert.equal(original.state, "notMember");
    const code = role === "elevated" ? "AGENT_OVERPRIVILEGED" : "AGENT_NOT_MEMBER";
    await assert.rejects(host.patchAgent(address, { duties: ["briefing", "audit"] }), refusal(code));
    await assert.rejects(host.patchAgent(address, { runNow: true }), refusal(code));
    await host.patchAgent(address, { paused: true });
    await assert.rejects(host.patchAgent(address, { paused: false, duties: [] }), refusal(code));
    assert.equal(keys.get(address)?.paused, true);
    assert.deepEqual(host.store.getProfile(address)?.duties, ["briefing"]);
  });
}

test("lifecycle requires current membership and an approved policy before automatic watch", async t => {
  const { open, keys, member, address } = lifecycleFixture();
  const { host, close } = open();
  t.after(close);
  const requester = { principal: member.address };
  await assert.rejects(host.patchAgent(address, { duties: [] }, { principal: makeWallet().address }), refusal("NOT_A_MEMBER"));
  const stopped = await host.patchAgent(address, { paused: true, duties: ["briefing"] }, requester);
  assert.equal(stopped.state, "paused");
  await assert.rejects(host.patchAgent(address, { paused: false, duties: ["watch"] }, requester), refusal("POLICY_REQUIRED"));
  await assert.rejects(host.patchAgent(address, { paused: false, runNow: true }, requester), refusal("POLICY_REQUIRED"));
  assert.equal(keys.get(address)?.paused, true);
  assert.deepEqual(host.store.getProfile(address)?.duties, ["briefing"]);
  await host.putPolicy(address, await signPolicy(address, member), requester);
  const current = await host.patchAgent(address, { paused: false, duties: ["watch"] }, requester);
  assert.equal(current.state, "active");
  assert.equal(current.policyApproval?.state, "approved");
  assert.deepEqual(current.duties, ["watch"]);
});

test("lifecycle restores implicit or saved duties when a local write fails", async t => {
  const { open, keys, address } = lifecycleFixture();
  const { host, close } = open();
  t.after(close);
  keys.pause(address);
  const apply = keys.setPaused.bind(keys);
  keys.setPaused = () => { throw new Error("Key unavailable"); };
  const change = () => host.patchAgent(address, { paused: false, duties: ["briefing"] });
  await assert.rejects(change(), /Key unavailable/);
  assert.equal(host.store.getProfile(address), null);
  const existing = host.store.saveProfile(address, { label: "Original", duties: ["audit"], updatedAt: NOW - 1 });
  await assert.rejects(change(), /Key unavailable/);
  assert.deepEqual(host.store.getProfile(address), existing);
  keys.setPaused = (address, paused) => {
    const key = apply(address, paused);
    if (!paused) throw new Error("Directory sync failed");
    return key;
  };
  await assert.rejects(change(), /Directory sync failed/);
  assert.equal(keys.get(address)?.paused, true);
  assert.deepEqual(host.store.getProfile(address), existing);
  keys.setPaused = apply;
  host.store.saveProfile = () => { throw new Error("Profile unavailable"); };
  await assert.rejects(change(), /Profile unavailable/);
  assert.equal(keys.get(address)?.paused, true);
  assert.deepEqual(host.store.getProfile(address), existing);
});
