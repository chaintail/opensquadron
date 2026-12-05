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
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@opensquadron/agent";
import type { SwapPlanRequest, TreasurySource } from "@opensquadron/agent";
import { AgentPermissionError } from "@opensquadron/agent/server";
import { policySigningMessage, preparePolicy, policyShapeProblems } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadSquadron } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, parseTransaction, proposalPda, squadsInstructionName, transactionPda } from "@opensquadron/txcheck";
import { advance, approve, createVaultTransaction, makeSvm, propose, requireSuccess, sendV0, setupMultisig, systemTransferData } from "@opensquadron/testkit";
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
