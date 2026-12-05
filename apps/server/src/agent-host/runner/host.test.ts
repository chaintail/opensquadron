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
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type {
  AccountInfo, Address, InnerPlan, MarketData, RpcClient, Sig, SignatureStatus, ValuedBalance,
} from "@opensquadron/contracts";
import { AgentRunRecordSchema, agentMemo } from "@opensquadron/contracts/agentic";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@opensquadron/agent";
import type { SwapPlanRequest, TreasurySource } from "@opensquadron/agent";
import { AgentPermissionError } from "@opensquadron/agent/server";
import { policySigningMessage, preparePolicy, policyShapeProblems } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadSquadron } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, parseTransaction, squadsInstructionName } from "@opensquadron/txcheck";
import { advance, createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import { NotificationStore } from "../../notify/index.ts";
import { localRpc } from "../../watcher/test-rpc.ts";
import { Auth } from "../../core/auth.ts";
import { encodeBase58 } from "../../core/base58.ts";
import { loadConfig } from "../../core/config.ts";
import { HttpError } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import type { CoreServices } from "../../core/app.ts";
import { AgentKeyService, ServerSecret } from "../keys/index.ts";
import {
  AgentHostStore,
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  createAgentHost,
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
  const config = loadConfig({ PORT: "38011", DATABASE_PATH: dbPath, SIWS_ORIGIN: "https://treasury.example" });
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
    const host = createAgentHost(core, { rpc, keys, now: () => NOW });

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
