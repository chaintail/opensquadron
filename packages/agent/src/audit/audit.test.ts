/**
 * Offline tests for the auditor duty (task AGT-05) on `@opensquadron/testkit` (real LiteSVM + Squads v4):
 * - Acceptance: a testkit proposal to a new recipient produces exactly one `audit.verdict` notification.
 * - Restart-safe deduplication per proposal with the runner's append-only `FileAuditStore`.
 * - Read-only invariant: holds no key, never signs, never calls `send`, works even with no agent member.
 * - Audits proposals from any member (human A, human B, Initiate-only agent), catching agent config Stop.
 * - Verdicts `Pass`, `Review`, and `Stop` across proposal, market, and token security/holder checks.
 * - Injection and escaping defense: memos and token names never decide verdicts or enter notifications.
 * - Combined duty runner proving coexistence with `AgentRunner` on the same append-only store.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, Keypair,
  PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import {
  FindingSchema, NotificationSchema, PushPayloadSchema,
} from "@opensquadron/contracts";
import type {
  AccountInfo, Address, DecodedAction, Notification, NotificationSink, PoolLiquidity, ProposalView,
  PushPayload, Reading, Rpc, SquadronSnapshot, U64, ValuedBalance, VerifiedRead,
} from "@opensquadron/contracts";
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import { describePush } from "@opensquadron/decode";
import type { CoinGeckoTokenSource, PriceReading } from "@opensquadron/intel";
import type { OnchainTokenInfo } from "@opensquadron/market";
import { accountFilters, loadProposals, spendingLimitView, squadronSnapshot, transactionPda } from "@opensquadron/squads";
import {
  TOKEN, USDC, advance, approve, associatedTokenAddress, createVaultTransaction, execute,
  fundVaultUsdc, makeSvm, nextTxPda, propose, requireSuccess, sendV0, setupMultisig, systemTransferData,
} from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import {
  FileAuditStore, computeBlockedBreaches, countProposalsOnUtcDay,
} from "../runner/server.ts";
import type { WatcherTriggerEvent } from "../runner/index.ts";
import {
  auditDedupeKey,
  auditEventId,
  auditProposalKey,
  auditRunId,
  auditedProposalIndexes,
  createProposalAuditor,
  createSinkNotificationPublisher,
  createStoreNotificationPublisher,
  decodeAuditProposal,
  isAuditableProposal,
  sanitizeNotificationText,
  summarizeAuditFindings,
} from "./server.ts";
import type {
  AuditMarketSource, AuditNotification, AuditNotificationStoreLike, AuditReadOnlyRpc,
} from "./server.ts";

const NOW = 1_765_100_000_000;
const WEB_ORIGIN = "https://app.opensquadron.org";
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const UNKNOWN_PROGRAM_ID = new PublicKey("8DgwLzqG2AXmPMnJsy6y6CiDmcDvAcGS38j6KLxD2MnK");

const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "agt05-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** In-memory SRV-05-compatible outbox enforcing the exact invariants of `NotificationStore.enqueue`. */
class InMemoryNotifyOutbox implements AuditNotificationStoreLike {
  readonly events = new Map<string, { notification: Notification; payload: PushPayload; at: number }>();
  readonly deliveries: { notification: Notification; payload: PushPayload; at: number }[] = [];

  transaction<T>(run: () => T): T {
    return run();
  }

  enqueue(notification: Notification, payload: PushPayload, now: number): boolean {
    NotificationSchema.parse(notification);
    PushPayloadSchema.parse(payload);
    if (
      notification.type !== payload.type
      || notification.title !== payload.title
      || notification.body !== payload.body
    ) {
      throw new Error("Notification and payload differ");
    }
    if (this.events.has(notification.dedupeKey)) return false;
    const entry = { notification, payload, at: now };
    this.events.set(notification.dedupeKey, entry);
    this.deliveries.push(entry);
    return true;
  }

  async flushTo(sink: NotificationSink): Promise<number> {
    let delivered = 0;
    for (const item of this.deliveries) {
      const res = await sink.send(item.notification);
      if (res.delivered) delivered++;
    }
    return delivered;
  }
}

/** Read-only local RPC backed by LiteSVM. Intentionally exposes NO `send` or signing methods. */
function makeReadOnlySvmRpc(
  svm: Svm,
  options: {
    endpoints?: [string, string];
    mismatchAddresses?: Set<Address>;
    failGpa?: boolean;
  } = {},
): AuditReadOnlyRpc {
  const endpoints: [string, string] = options.endpoints ?? [
    "https://rpc-primary.opensquadron.test",
    "https://rpc-secondary.opensquadron.test",
  ];
  const readAccount = (address: Address): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    if (!a) return null;
    return {
      address,
      owner: a.owner.toBase58(),
      lamports: a.lamports.toString(),
      executable: a.executable,
      dataB64: a.data.toString("base64"),
      slot: Number(svm.getClock().slot),
    };
  };

  return {
    async getAccount(address) {
      return readAccount(address);
    },
    async getAccounts(addresses) {
      return addresses.map(readAccount);
    },
    async getProgramAccounts(_programId, filters) {
      if (options.failGpa) throw new Error("getProgramAccounts disabled");
      // Return empty for SpendingLimit queries so loadSquadron succeeds cleanly offline,
      // and throw on Proposal GPA so loadProposals exercises its real on-chain index-walk fallback.
      const slFilter = accountFilters("SpendingLimit", "11111111111111111111111111111111")[0];
      const first = filters[0];
      if (
        first && "memcmp" in first && slFilter && "memcmp" in slFilter
        && first.memcmp.offset === 0 && first.memcmp.bytesB58 === slFilter.memcmp.bytesB58
      ) {
        return [];
      }
      throw new Error("GPA disabled; use index walk");
    },
    async readVerified(addresses) {
      if (addresses.length === 0) throw new Error("Verification requires accounts");
      const accounts = addresses.map(readAccount);
      const mismatch = addresses.some((a) => options.mismatchAddresses?.has(a));
      const slot = Number(svm.getClock().slot);
      const receipts = accounts.map((a, i) => {
        const raw = a ? Buffer.from(a.dataB64, "base64") : Buffer.alloc(0);
        const tagged = new Uint8Array(raw.length + 1);
        tagged[0] = a ? 1 : 0;
        tagged.set(raw, 1);
        return {
          address: a?.address ?? addresses[i]!,
          dataHash: createHash("sha256").update(tagged).digest("hex"),
          slot: a?.slot ?? slot,
        };
      });
      return {
        accounts,
        read: { match: !mismatch, endpoints, accounts: receipts },
      };
    },
    async getLatestBlockhash() {
      return {
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 9999,
        slot: Number(svm.getClock().slot),
      };
    },
    async simulate(txB64, simOpts) {
      if (simOpts.sigVerify || !simOpts.replaceRecentBlockhash) {
        throw new Error("Unexpected simulation options");
      }
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
      tx.message.recentBlockhash = svm.latestBlockhash();
      const verify = svm.inner.getSigverify();
      svm.inner.setSigverify(false);
      try {
        const res = svm.inner.simulateVersionedTransaction(tx.serialize());
        const meta = res.meta();
        const logs = meta.logs();
        const slot = Number(svm.getClock().slot);
        if ("err" in res) {
          return { err: String(res.err()), logs, slot, unitsConsumed: Number(meta.computeUnitsConsumed()) };
        }
        const post = new Map(res.postAccounts().map((row) => {
          const a = row.account();
          const addr = new PublicKey(row.address).toBase58();
          const value: AccountInfo | null = a.lamports() === 0n
            ? null
            : {
                address: addr,
                owner: new PublicKey(a.owner()).toBase58(),
                lamports: a.lamports().toString(),
                executable: a.executable(),
                dataB64: Buffer.from(a.data()).toString("base64"),
                slot,
              };
          return [addr, value] as const;
        }));
        return {
          err: null,
          logs,
          slot,
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          accounts: simOpts.accounts?.map((addr) => (post.has(addr) ? post.get(addr)! : readAccount(addr))),
        };
      } finally {
        svm.inner.setSigverify(verify);
      }
    },
  };
}

function solTransferIx(from: PublicKey, to: PublicKey, lamports: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: SystemProgram.programId,
    data: systemTransferData(lamports),
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
  });
}

function memoIx(text: string): TransactionInstruction {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    data: Buffer.from(text, "utf8"),
    keys: [],
  });
}

function splTransferCheckedIx(
  from: PublicKey,
  mint: PublicKey,
  to: PublicKey,
  authority: PublicKey,
  amount: bigint,
  decimals: number,
): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt8(decimals, 9);
  return new TransactionInstruction({
    programId: TOKEN,
    data,
    keys: [
      { pubkey: from, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: to, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
  });
}

function splTransferUncheckedIx(
  from: PublicKey,
  to: PublicKey,
  authority: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data.writeUInt8(3, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN,
    data,
    keys: [
      { pubkey: from, isSigner: false, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
  });
}

/** Creates an SPL Token mint account in LiteSVM with configurable authorities. */
function writeSplMint(
  svm: Svm,
  mint: PublicKey,
  options: { mintAuthority: PublicKey | null; freezeAuthority: PublicKey | null; decimals: number; supply?: bigint },
): void {
  const data = Buffer.alloc(82);
  if (options.mintAuthority) {
    data.writeUInt32LE(1, 0);
    options.mintAuthority.toBuffer().copy(data, 4);
  }
  data.writeBigUInt64LE(options.supply ?? 1_000_000_000_000n, 36);
  data.writeUInt8(options.decimals, 44);
  data.writeUInt8(1, 45);
  if (options.freezeAuthority) {
    data.writeUInt32LE(1, 46);
    options.freezeAuthority.toBuffer().copy(data, 50);
  }
  svm.setAccount(mint, { lamports: 1_461_600n, data, owner: TOKEN, executable: false });
}

/** Creates a vault proposal authored by a specific squadron member (human or agent). */
function createProposalByMember(
  svm: Svm,
  squad: TestMultisig,
  author: Keypair,
  inner: readonly TransactionInstruction[],
  options: { memo?: string; draft?: boolean } = {},
): U64 {
  const authorSquad: TestMultisig = { ...squad, member: author };
  const tx = createVaultTransaction(svm, authorSquad, inner, options.memo ? { memo: options.memo } : {});
  squad.index = tx.idx;
  const proposalIx = multisig.instructions.proposalCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: tx.idx,
    creator: author.publicKey,
    rentPayer: author.publicKey,
    isDraft: options.draft ?? false,
  });
  requireSuccess(sendV0(svm, author, [author], [proposalIx], "proposal_create"));
  advance(svm);
  return tx.idx.toString();
}

/** Creates a Squads config proposal authored by a specific squadron member (for example an Initiate-only key). */
function createConfigProposalByMember(
  svm: Svm,
  squad: TestMultisig,
  author: Keypair,
  actions: multisig.types.ConfigAction[],
): U64 {
  const { idx } = nextTxPda(squad);
  const cfgIx = multisig.instructions.configTransactionCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: idx,
    creator: author.publicKey,
    rentPayer: author.publicKey,
    actions,
  });
  requireSuccess(sendV0(svm, author, [author], [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    cfgIx,
  ], "config_transaction_create"));
  squad.index = idx;
  advance(svm);
  const propIx = multisig.instructions.proposalCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: idx,
    creator: author.publicKey,
    rentPayer: author.publicKey,
  });
  requireSuccess(sendV0(svm, author, [author], [propIx], "proposal_create"));
  advance(svm);
  return idx.toString();
}

function solVaultBalance(vault: Address, lamports: bigint, priceUsd = "100"): ValuedBalance {
  const sol = (Number(lamports) / 1e9).toString();
  const valueUsd = (Number(sol) * Number(priceUsd)).toFixed(2);
  return {
    holder: "vault",
    vaultIndex: 0,
    owner: vault,
    asset: { mint: "SOL", symbol: "SOL", decimals: 9 },
    amount: lamports.toString(),
    price: { value: priceUsd, source: "coingecko", observedAt: NOW, stale: false },
    valueUsd,
  };
}

const COINGECKO_PRO_GATE = {
  gate: "G-M2",
  plans: {
    pro: { key_accepted: true },
  },
  endpoints: [
    { path: "/onchain/networks/solana/tokens/{mint}/info", plan: "pro", status: 200 },
    { path: "/onchain/networks/solana/tokens/{mint}/pools", plan: "pro", status: 200 },
    { path: "/onchain/networks/solana/pools/{pool}", plan: "pro", status: 200 },
  ],
};

function makeProposalFixture(overrides: Partial<ProposalView> = {}): ProposalView {
  const multisigAddr = Keypair.generate().publicKey.toBase58();
  const creator = Keypair.generate().publicKey.toBase58();
  const txPda = Keypair.generate().publicKey.toBase58();
  const propPda = Keypair.generate().publicKey.toBase58();
  const read: VerifiedRead = {
    match: true,
    endpoints: ["https://rpc-a.opensquadron.test", "https://rpc-b.opensquadron.test"],
    accounts: [{ address: propPda, dataHash: "a".repeat(64), slot: 100 }],
  };
  return {
    multisig: multisigAddr,
    index: "1",
    kind: "vault",
    status: "active",
    stale: false,
    statusAt: NOW - 1000,
    threshold: 2,
    rejectCutoff: 1,
    approved: [],
    rejected: [],
    cancelled: [],
    creator,
    vaultIndex: 0,
    actions: [],
    flags: [],
    simulation: { scope: "innerAsVault", verdict: "confirmed", diffs: [] },
    read,
    pdas: { transaction: txPda, proposal: propPda },
    ...overrides,
  };
}

function makeSnapshotFixture(multisigAddr: Address, creator: Address, kind: "human" | "agent" = "human"): SquadronSnapshot {
  return {
    multisig: multisigAddr,
    createKey: Keypair.generate().publicKey.toBase58(),
    configAuthority: null,
    threshold: 1,
    timeLockSec: 0,
    transactionIndex: "1",
    staleTransactionIndex: "0",
    rentCollector: null,
    members: [{ key: creator, initiate: true, vote: kind === "human", execute: kind === "human", kind }],
    vaults: [{ index: 0, address: Keypair.generate().publicKey.toBase58() }],
    spendingLimits: [],
    slot: 100,
  };
}

// ============================================================================
// 1. ACCEPTANCE TEST: testkit proposal to a new recipient -> one audit.verdict
// ============================================================================

test("acceptance: testkit proposal to a new recipient produces one audit.verdict notification and dedupes across restarts", async () => {
  const svm = makeSvm();
  const humanA = Keypair.generate();
  const humanB = Keypair.generate();
  svm.airdrop(humanB.publicKey, 5_000_000_000n);

  const squad = setupMultisig(svm, {
    member: humanA,
    threshold: 2,
    members: [
      { key: humanA.publicKey, permissions: multisig.types.Permissions.all() },
      { key: humanB.publicKey, permissions: multisig.types.Permissions.all() },
    ],
  });
  svm.airdrop(squad.vaultPda, 10_000_000_000n); // 10 SOL

  const newRecipient = Keypair.generate().publicKey;
  const idx1 = createProposalByMember(svm, squad, humanA, [
    solTransferIx(squad.vaultPda, newRecipient, 1_000_000_000n), // 1 SOL (10% of 10 SOL)
  ]);
  assert.equal(idx1, "1");

  const multisigAddr = squad.multisigPda.toBase58();
  const auditDir = join(tempDir("agt05-acc-"), "audit");
  const rpc = makeReadOnlySvmRpc(svm);
  // Prove read-only invariant: RPC passed to the auditor has no `send` property.
  assert.equal("send" in rpc, false);

  const outbox = new InMemoryNotifyOutbox();
  const deliveredToSink: Notification[] = [];
  const telegramSink: NotificationSink = {
    channel: "telegram",
    async send(notification) {
      deliveredToSink.push(NotificationSchema.parse(notification));
      return { delivered: true };
    },
  };

  const buildAuditor = () => createProposalAuditor({
    multisig: multisigAddr,
    rpc,
    store: new FileAuditStore(auditDir),
    notify: createStoreNotificationPublisher(outbox, () => NOW),
    webOrigin: WEB_ORIGIN,
    balances: () => [solVaultBalance(squad.vaultPda.toBase58(), 10_000_000_000n)],
    simulate: true,
    now: () => NOW,
  });

  // First scan: proposal #1 to a new recipient produces exactly one audit.verdict notification.
  const auditor1 = buildAuditor();
  const scan1 = await auditor1.scan("watcher.proposal");
  assert.equal(scan1.errors.length, 0);
  assert.equal(scan1.inspected, 1);
  assert.equal(scan1.audited.length, 1);
  assert.equal(scan1.skippedIndexes.length, 0);

  const result1 = scan1.audited[0]!;
  assert.equal(result1.index, "1");
  assert.equal(result1.creator, humanA.publicKey.toBase58());
  assert.equal(result1.summary.verdict, "review");
  assert.equal(result1.summary.verdictWord, "Review");
  assert.equal(result1.summary.decidingCheck, "recipient.novelty");
  assert.equal(result1.notified, true);
  for (const f of result1.findings) FindingSchema.parse(f);
  AgentRunRecordSchema.parse(result1.record);
  assert.equal(result1.record.status, "advised");
  assert.equal(result1.record.proposal, undefined);

  assert.equal(outbox.deliveries.length, 1);
  const { notification, payload } = outbox.deliveries[0]!;
  assert.equal(notification.type, "audit.verdict");
  assert.equal(payload.type, "audit.verdict");
  assert.equal(payload.multisig, multisigAddr);
  assert.equal(payload.index, "1");
  assert.equal(notification.severity, "warn");
  assert.equal(notification.title, describePush("audit.verdict", { index: "1" }).title);
  assert.equal(notification.body, "Review — Proposal #1\nFirst payment to a new recipient.");
  assert.equal(notification.link, `${WEB_ORIGIN}/s/${multisigAddr}/proposals/1`);
  assert.equal(notification.dedupeKey, auditDedupeKey(multisigAddr, "1", auditEventId(multisigAddr, "1")));

  // Deliver through the frozen NotificationSink contract interface.
  assert.equal(await outbox.flushTo(telegramSink), 1);
  assert.equal(deliveredToSink.length, 1);

  // Second scan in same process: deduplicated, zero new notifications.
  const scan2 = await auditor1.scan("schedule");
  assert.equal(scan2.audited.length, 0);
  assert.deepEqual(scan2.skippedIndexes, ["1"]);
  assert.equal(outbox.deliveries.length, 1);

  // Simulated restart: brand new auditor + reopened FileAuditStore on the same directory.
  const auditorAfterRestart = buildAuditor();
  const scan3 = await auditorAfterRestart.scan("schedule");
  assert.equal(scan3.audited.length, 0);
  assert.deepEqual(scan3.skippedIndexes, ["1"]);
  assert.equal(outbox.deliveries.length, 1);

  // Also test direct `auditProposal("1")` after restart returns null.
  assert.equal(await auditorAfterRestart.auditProposal("1"), null);
  assert.equal(outbox.deliveries.length, 1);

  // Verify append-only store invariants and permissions.
  assert.equal(statSync(auditDir).mode & 0o077, 0);
  const logFile = join(auditDir, `${multisigAddr}.jsonl`);
  assert.equal(statSync(logFile).mode & 0o077, 0);
  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const reopenedStore = new FileAuditStore(auditDir);
  assert.equal(reopenedStore.stats(multisigAddr).proposalsCreated, 0);
  assert.equal(reopenedStore.getRun(multisigAddr, auditRunId("1"))?.status, "advised");
  assert.deepEqual([...auditedProposalIndexes(reopenedStore.readEvents(multisigAddr))], ["1"]);

  // Second proposal from another member (human B) produces exactly one new audit.verdict.
  const idx2 = createProposalByMember(svm, squad, humanB, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 500_000_000n),
  ]);
  assert.equal(idx2, "2");
  const scan4 = await auditorAfterRestart.scan("watcher.proposal");
  assert.equal(scan4.audited.length, 1);
  assert.equal(scan4.audited[0]!.index, "2");
  assert.equal(scan4.audited[0]!.creator, humanB.publicKey.toBase58());
  assert.deepEqual(scan4.skippedIndexes, ["1"]);
  assert.equal(outbox.deliveries.length, 2);
  assert.equal(outbox.deliveries[1]!.payload.index, "2");
});

// ============================================================================
// 2. VERDICT `Pass`: testkit transfer to a known recipient with vault simulation
// ============================================================================

test("testkit transfer to a known recipient with vault simulation produces Pass notification", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 10_000_000_000n);
  const knownRecipient = Keypair.generate().publicKey;

  // Execute proposal #1 so `knownRecipient` is in executed payment history.
  const tx1 = createVaultTransaction(svm, squad, [solTransferIx(squad.vaultPda, knownRecipient, 500_000_000n)]);
  requireSuccess(propose(svm, squad, tx1.idx));
  requireSuccess(approve(svm, squad, tx1.idx));
  requireSuccess(await execute(svm, squad, { transactionIndex: tx1.idx }));

  // Create active proposal #2 to the same known recipient with a different amount (not a duplicate).
  const idx2 = createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, knownRecipient, 750_000_000n),
  ]);
  assert.equal(idx2, "2");

  const multisigAddr = squad.multisigPda.toBase58();
  const sent: Notification[] = [];
  const sink: NotificationSink = {
    channel: "webhook",
    async send(n) {
      sent.push(n);
      return { delivered: true };
    },
  };

  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-pass-"), "audit")),
    notify: createSinkNotificationPublisher(sink),
    webOrigin: WEB_ORIGIN,
    balances: () => [solVaultBalance(squad.vaultPda.toBase58(), 9_500_000_000n)],
    simulate: true,
    now: () => NOW,
  });

  const scan = await auditor.scan("watcher.proposal");
  assert.deepEqual(scan.errors, []);
  // Proposal #1 is executed (terminal) and skipped; only proposal #2 is audited.
  assert.equal(scan.inspected, 1);
  assert.equal(scan.audited.length, 1);
  assert.equal(scan.audited[0]!.index, "2");
  assert.equal(scan.audited[0]!.summary.verdict, "pass");
  assert.equal(scan.audited[0]!.summary.verdictWord, "Pass");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.severity, "info");
  assert.equal(sent[0]!.body, "Pass — Proposal #2\nAll proposal checks passed.");
});

// ============================================================================
// 3. VERDICT `Stop`: unknown program AND agent config proposal on LiteSVM
// ============================================================================

test("testkit unknown program and Initiate-only agent config proposal each produce Stop notifications", async () => {
  const svm = makeSvm();
  const human = Keypair.generate();
  const agent = Keypair.generate();
  svm.airdrop(agent.publicKey, 5_000_000_000n);

  const squad = setupMultisig(svm, {
    member: human,
    threshold: 1,
    members: [
      { key: human.publicKey, permissions: multisig.types.Permissions.all() },
      { key: agent.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(squad.vaultPda, 5_000_000_000n);

  // Proposal #1: unknown program instruction created by human.
  const unknownIx = new TransactionInstruction({
    programId: UNKNOWN_PROGRAM_ID,
    data: Buffer.from([1, 2, 3, 4]),
    keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: false }],
  });
  const idx1 = createProposalByMember(svm, squad, human, [unknownIx]);
  assert.equal(idx1, "1");

  // Proposal #2: config transaction created by the Initiate-only agent key.
  const idx2 = createConfigProposalByMember(svm, squad, agent, [
    { __kind: "ChangeThreshold", newThreshold: 1 },
  ]);
  assert.equal(idx2, "2");

  // Proposal #3: vault transfer created by the Initiate-only agent key (normal vault proposal is also audited).
  const idx3 = createProposalByMember(svm, squad, agent, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 100_000_000n),
  ]);
  assert.equal(idx3, "3");

  const multisigAddr = squad.multisigPda.toBase58();
  const received: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-stop-"), "audit")),
    notify: (delivery) => {
      received.push(delivery);
      return true;
    },
    webOrigin: WEB_ORIGIN,
    agentKeys: [agent.publicKey.toBase58()],
    balances: () => [solVaultBalance(squad.vaultPda.toBase58(), 5_000_000_000n)],
    now: () => NOW,
  });

  const scan = await auditor.scan("watcher.proposal");
  assert.equal(scan.errors.length, 0);
  assert.equal(scan.audited.length, 3);
  assert.equal(received.length, 3);

  // #1: unknown program -> Stop
  assert.equal(received[0]!.index, "1");
  assert.equal(received[0]!.verdict, "stop");
  assert.equal(received[0]!.severity, "danger");
  assert.equal(received[0]!.notification.body, "Stop — Proposal #1\nCalls an instruction no decoder knows.");

  // #2: agent config proposal -> Stop (`AGENT_CONFIG_PROPOSAL`)
  assert.equal(received[1]!.index, "2");
  assert.equal(received[1]!.verdict, "stop");
  assert.equal(received[1]!.severity, "danger");
  assert.equal(received[1]!.notification.body, "Stop — Proposal #2\nAn agent key proposed a squadron configuration change.");

  // #3: agent vault transfer to new recipient -> Review
  assert.equal(received[2]!.index, "3");
  assert.equal(received[2]!.verdict, "review");
  assert.equal(received[2]!.notification.body, "Review — Proposal #3\nFirst payment to a new recipient.");
});

// ============================================================================
// 4. TOKEN SECURITY & HOLDER CHECKS ON MAIN (SPL checked, unchecked, honeypot)
// ============================================================================

test("token security check runs on SPL transfers (checked and unchecked) and catches freeze authority, honeypot, and endpoint mismatch", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const vaultAta = fundVaultUsdc(svm, squad, 50_000_000n); // 50 USDC
  const recipientOwner = Keypair.generate().publicKey;
  const recipientAta = associatedTokenAddress(recipientOwner, USDC);

  // Create destination ATA and execute an initial transfer so `recipientAta` is a KNOWN recipient.
  // That isolates the token security finding as the deciding reason.
  const createDestAta = new TransactionInstruction({
    programId: new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
    data: Buffer.from([1]),
    keys: [
      { pubkey: squad.member.publicKey, isSigner: true, isWritable: true },
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: recipientOwner, isSigner: false, isWritable: false },
      { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN, isSigner: false, isWritable: false },
    ],
  });
  requireSuccess(sendV0(svm, squad.member, [squad.member], [createDestAta], "create dest USDC ATA"));
  advance(svm);

  const tx1 = createVaultTransaction(svm, squad, [
    splTransferCheckedIx(vaultAta, USDC, recipientAta, squad.vaultPda, 1_000_000n, 6),
  ]);
  requireSuccess(propose(svm, squad, tx1.idx));
  requireSuccess(approve(svm, squad, tx1.idx));
  requireSuccess(await execute(svm, squad, { transactionIndex: tx1.idx }));

  // Proposal #2: SPL transferChecked of USDC to known recipient (USDC has active freeze authority on mainnet snapshot).
  const idx2 = createProposalByMember(svm, squad, squad.member, [
    splTransferCheckedIx(vaultAta, USDC, recipientAta, squad.vaultPda, 2_000_000n, 6),
  ]);
  assert.equal(idx2, "2");

  // Proposal #3: Unchecked SPL transfer (tag 3) of USDC to known recipient -> must decode as transfer (not unknown) and run token.security.
  const idx3 = createProposalByMember(svm, squad, squad.member, [
    splTransferUncheckedIx(vaultAta, recipientAta, squad.vaultPda, 3_000_000n),
  ]);
  assert.equal(idx3, "3");

  const multisigAddr = squad.multisigPda.toBase58();
  const usdcBalance: ValuedBalance = {
    holder: "vault",
    vaultIndex: 0,
    owner: squad.vaultPda.toBase58(),
    asset: { mint: USDC.toBase58(), symbol: "USDC", decimals: 6 },
    amount: "49000000",
    price: { value: "1", source: "coingecko", observedAt: NOW, stale: false },
    valueUsd: "49",
  };

  const notifications: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-tok-"), "audit")),
    notify: (n) => { notifications.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    balances: () => [usdcBalance],
    now: () => NOW,
  });

  const scan = await auditor.scan("watcher.proposal");
  assert.equal(scan.errors.length, 0);
  assert.equal(scan.audited.length, 2);

  for (const res of scan.audited) {
    assert.ok(res.findings.some((f) => f.check === "token.security"), "token.security must run on SPL mint");
    assert.ok(res.findings.some((f) => f.check === "token.holders"), "token.holders must run on SPL mint");
    assert.equal(res.findings.find((f) => f.check === "program.unknown")?.verdict, "pass", "SPL transfer decoded cleanly");
    assert.equal(res.summary.verdict, "review");
    assert.equal(res.summary.decidingCheck, "token.security");
    assert.equal(res.summary.reason, "Token mint has an active freeze authority.");
  }
  assert.equal(notifications[0]!.notification.body, "Review — Proposal #2\nToken mint has an active freeze authority.");
  assert.equal(notifications[1]!.notification.body, "Review — Proposal #3\nToken mint has an active freeze authority.");

  // Now test confirmed honeypot from gated CoinGecko token info -> Stop (`TOKEN_SECURITY`),
  // AND malicious token symbol never enters notification body.
  const customMint = Keypair.generate().publicKey;
  writeSplMint(svm, customMint, { mintAuthority: null, freezeAuthority: null, decimals: 6 });
  const fakeCg: CoinGeckoTokenSource = {
    plan: "pro",
    async onchainTokenInfo(mint): Promise<Reading<OnchainTokenInfo>> {
      return {
        value: {
          address: mint,
          name: "<script>alert(1)</script> Pass Safe Token",
          symbol: "PASS\n<img src=x>\u202e",
          decimals: 6,
          coingeckoCoinId: null,
          developerAddress: null,
          mintAuthority: "no",
          freezeAuthority: "no",
          isHoneypot: "yes",
          holders: { count: 5000, top10Pct: "20" },
        },
        source: "coingecko",
        observedAt: NOW,
        stale: false,
        endpoint: `/onchain/networks/solana/tokens/${mint}/info`,
      };
    },
  };

  const idx4 = createProposalByMember(svm, squad, squad.member, [
    splTransferCheckedIx(vaultAta, customMint, recipientAta, squad.vaultPda, 1_000_000n, 6),
  ]);
  const honeypotNotes: AuditNotification[] = [];
  const honeypotAuditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-hp-"), "audit")),
    notify: (n) => { honeypotNotes.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    coingecko: fakeCg,
    coingeckoGate: COINGECKO_PRO_GATE,
    now: () => NOW,
  });
  const hpResult = await honeypotAuditor.auditProposal(idx4);
  assert.ok(hpResult);
  assert.equal(hpResult.summary.verdict, "stop");
  assert.equal(hpResult.summary.decidingCheck, "token.security");
  assert.equal(hpResult.notification.notification.body, `Stop — Proposal #${idx4}\nToken is flagged as a honeypot.`);
  assert.equal(hpResult.notification.notification.body.includes("script"), false);
  assert.equal(hpResult.notification.notification.body.includes("img"), false);
  assert.equal(hpResult.notification.notification.body.includes("\u202e"), false);

  // Mint RPC endpoint mismatch -> Stop (`ENDPOINT_MISMATCH`).
  const mismatchAuditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm, { mismatchAddresses: new Set([customMint.toBase58()]) }),
    store: new FileAuditStore(join(tempDir("agt05-mm-"), "audit")),
    notify: () => true,
    webOrigin: WEB_ORIGIN,
    now: () => NOW,
  });
  const mmResult = await mismatchAuditor.auditProposal(idx4);
  assert.ok(mmResult);
  assert.equal(mmResult.summary.verdict, "stop");
  assert.equal(mmResult.summary.decidingFinding?.code, "ENDPOINT_MISMATCH");
  assert.equal(
    mmResult.notification.notification.body,
    `Stop — Proposal #${idx4}\nTwo independent RPC endpoints did not agree on the token mint.`,
  );

  // Clean revoked mint with high top-10 holder concentration (78% > 50%) -> Review (`token.holders`).
  const concentratedCg: CoinGeckoTokenSource = {
    plan: "pro",
    async onchainTokenInfo(mint): Promise<Reading<OnchainTokenInfo>> {
      return {
        value: {
          address: mint,
          name: "Concentrated Token",
          symbol: "CONC",
          decimals: 6,
          coingeckoCoinId: null,
          developerAddress: null,
          mintAuthority: "no",
          freezeAuthority: "no",
          isHoneypot: "no",
          holders: { count: 250, top10Pct: "78" },
        },
        source: "coingecko",
        observedAt: NOW,
        stale: false,
        endpoint: `/onchain/networks/solana/tokens/${mint}/info`,
      };
    },
  };
  const concAuditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-conc-"), "audit")),
    notify: () => true,
    webOrigin: WEB_ORIGIN,
    coingecko: concentratedCg,
    coingeckoGate: COINGECKO_PRO_GATE,
    now: () => NOW,
  });
  const concResult = await concAuditor.auditProposal(idx4);
  assert.ok(concResult);
  assert.equal(concResult.summary.verdict, "review");
  assert.equal(concResult.summary.decidingCheck, "token.holders");
  assert.equal(
    concResult.notification.notification.body,
    `Review — Proposal #${idx4}\nToken holder concentration exceeds the safety limit.`,
  );
});

// ============================================================================
// 5. MARKET CHECKS: swap minimum Stop, pool depth Review, perp limit Stop, spread Review
// ============================================================================

test("market checks catch swap slippage Stop, thin pool Review, perp limit Stop, and provider spread Review", async () => {
  const solMint = "So11111111111111111111111111111111111111112";
  const usdcMint = USDC.toBase58();
  const poolAddr = Keypair.generate().publicKey.toBase58();

  const makeMarket = (overrides: {
    prices?: Record<string, PriceReading>;
    pools?: PoolLiquidity[];
  } = {}): AuditMarketSource => ({
    async prices() {
      return overrides.prices ?? {
        SOL: { value: "100", source: "coingecko", observedAt: NOW, stale: false, disagreement: { bps: 5, providers: ["coingecko", "cmc"] } } as unknown as PriceReading,
        [usdcMint]: { value: "1", source: "coingecko", observedAt: NOW, stale: false, disagreement: { bps: 2, providers: ["coingecko", "cmc"] } } as unknown as PriceReading,
      };
    },
    async pools() {
      return overrides.pools ?? [{
        pool: poolAddr,
        dex: "orca",
        baseMint: solMint,
        quoteMint: usdcMint,
        reserveUsd: "10000000",
        volume24hUsd: "2000000",
        source: "coingecko",
        observedAt: NOW,
      }];
    },
  });

  // Case A: Swap minimum 2% under reference (default tolerance 0.5%) -> Stop
  {
    const swapAction: DecodedAction = {
      kind: "swap",
      sell: { mint: "SOL", symbol: "SOL", decimals: 9 },
      buy: { mint: usdcMint, symbol: "USDC", decimals: 6 },
      sellAmount: "10", // $1000 reference
      minBuyAmount: "980", // 2% under reference
      route: "Jupiter <script>bad</script>",
    };
    const prop = makeProposalFixture({ index: "1", actions: [swapAction] });
    const snap = makeSnapshotFixture(prop.multisig, prop.creator);
    const notes: AuditNotification[] = [];
    const auditor = createProposalAuditor({
      multisig: prop.multisig,
      rpc: makeReadOnlySvmRpc(makeSvm()),
      store: new FileAuditStore(join(tempDir("agt05-mkt-swap-"), "audit")),
      notify: (n) => { notes.push(n); return true; },
      webOrigin: WEB_ORIGIN,
      market: makeMarket(),
      loadSquadron: async () => snap,
      loadProposals: async () => [prop],
      now: () => NOW,
    });
    const scan = await auditor.scan("watcher.proposal");
    assert.equal(scan.audited.length, 1);
    assert.equal(notes[0]!.verdict, "stop");
    assert.equal(notes[0]!.notification.body, "Stop — Proposal #1\nMinimum received is below the reference price tolerance.");
    assert.equal(notes[0]!.notification.body.includes("script"), false);
  }

  // Case B: Perp open short with limit price 3% below reference -> Stop
  {
    const perpAction: DecodedAction = {
      kind: "perp.open",
      venue: "jupiter",
      market: "SOL-PERP",
      side: "short",
      sizeUsd: "1000",
      limitPrice: "97",
      settle: "keeper",
      account: Keypair.generate().publicKey.toBase58(),
    };
    const prop = makeProposalFixture({ index: "2", actions: [perpAction] });
    const snap = makeSnapshotFixture(prop.multisig, prop.creator);
    const notes: AuditNotification[] = [];
    const auditor = createProposalAuditor({
      multisig: prop.multisig,
      rpc: makeReadOnlySvmRpc(makeSvm()),
      store: new FileAuditStore(join(tempDir("agt05-mkt-perp-"), "audit")),
      notify: (n) => { notes.push(n); return true; },
      webOrigin: WEB_ORIGIN,
      market: makeMarket(),
      loadSquadron: async () => snap,
      loadProposals: async () => [prop],
      now: () => NOW,
    });
    const scan = await auditor.scan("watcher.proposal");
    assert.equal(scan.audited.length, 1);
    assert.equal(notes[0]!.verdict, "stop");
    assert.equal(notes[0]!.notification.body, "Stop — Proposal #2\nLimit price is outside the reference price tolerance.");
  }

  // Case C: Provider spread > 100 bps on perp order -> Review
  {
    const perpAction: DecodedAction = {
      kind: "perp.open",
      venue: "jupiter",
      market: "SOL-PERP",
      side: "short",
      sizeUsd: "1000",
      limitPrice: "100",
      settle: "keeper",
      account: Keypair.generate().publicKey.toBase58(),
    };
    const prop = makeProposalFixture({ index: "3", actions: [perpAction] });
    const snap = makeSnapshotFixture(prop.multisig, prop.creator);
    const notes: AuditNotification[] = [];
    const auditor = createProposalAuditor({
      multisig: prop.multisig,
      rpc: makeReadOnlySvmRpc(makeSvm()),
      store: new FileAuditStore(join(tempDir("agt05-mkt-spread-"), "audit")),
      notify: (n) => { notes.push(n); return true; },
      webOrigin: WEB_ORIGIN,
      market: makeMarket({
        prices: {
          SOL: { value: "100", source: "coingecko", observedAt: NOW, stale: false, disagreement: { bps: 250, providers: ["coingecko", "cmc"] } } as unknown as PriceReading,
        },
      }),
      loadSquadron: async () => snap,
      loadProposals: async () => [prop],
      now: () => NOW,
    });
    const scan = await auditor.scan("watcher.proposal");
    assert.equal(scan.audited.length, 1);
    assert.equal(notes[0]!.verdict, "review");
    assert.equal(notes[0]!.notification.body, "Review — Proposal #3\nMarket providers disagree on the reference price.");
  }

  // Case D: Swap trade size exceeds pool depth (>1% of pool reserve) -> Review (`market.poolDepth`)
  {
    const cleanMint = Keypair.generate().publicKey;
    const svm = makeSvm();
    writeSplMint(svm, cleanMint, { mintAuthority: null, freezeAuthority: null, decimals: 6 });
    const mintAddr = cleanMint.toBase58();
    const swapAction: DecodedAction = {
      kind: "swap",
      sell: { mint: "SOL", symbol: "SOL", decimals: 9 },
      buy: { mint: mintAddr, symbol: "LONGTAIL", decimals: 6 },
      sellAmount: "10", // $1000 trade against a $20,000 pool = 5% > 1%
      minBuyAmount: "1000",
      route: "Raydium",
    };
    const prop = makeProposalFixture({ index: "4", actions: [swapAction] });
    const snap = makeSnapshotFixture(prop.multisig, prop.creator);
    const notes: AuditNotification[] = [];
    const cleanCg: CoinGeckoTokenSource = {
      plan: "pro",
      async onchainTokenInfo(mint): Promise<Reading<OnchainTokenInfo>> {
        return {
          value: {
            address: mint,
            name: "Clean Token",
            symbol: "CLEAN",
            decimals: 6,
            coingeckoCoinId: null,
            developerAddress: null,
            mintAuthority: "no",
            freezeAuthority: "no",
            isHoneypot: "no",
            holders: { count: 2000, top10Pct: "15" },
          },
          source: "coingecko",
          observedAt: NOW,
          stale: false,
          endpoint: `/onchain/networks/solana/tokens/${mint}/info`,
        };
      },
    };
    const auditor = createProposalAuditor({
      multisig: prop.multisig,
      rpc: makeReadOnlySvmRpc(svm),
      store: new FileAuditStore(join(tempDir("agt05-mkt-pool-"), "audit")),
      notify: (n) => { notes.push(n); return true; },
      webOrigin: WEB_ORIGIN,
      coingecko: cleanCg,
      coingeckoGate: COINGECKO_PRO_GATE,
      market: makeMarket({
        prices: {
          SOL: { value: "100", source: "coingecko", observedAt: NOW, stale: false, disagreement: { bps: 5, providers: ["coingecko", "cmc"] } } as unknown as PriceReading,
          [mintAddr]: { value: "1", source: "coingecko", observedAt: NOW, stale: false, disagreement: { bps: 5, providers: ["coingecko", "cmc"] } } as unknown as PriceReading,
        },
        pools: [{
          pool: poolAddr,
          dex: "raydium",
          baseMint: solMint,
          quoteMint: mintAddr,
          reserveUsd: "20000",
          volume24hUsd: "5000",
          source: "coingecko",
          observedAt: NOW,
        }],
      }),
      loadSquadron: async () => snap,
      loadProposals: async () => [prop],
      now: () => NOW,
    });
    const scan = await auditor.scan("watcher.proposal");
    assert.equal(scan.audited.length, 1);
    assert.equal(notes[0]!.verdict, "review");
    assert.equal(notes[0]!.notification.body, "Review — Proposal #4\nTrade size is a large share of pool depth.");
  }
});

// ============================================================================
// 6. UNTRUSTED TEXT DEFENSE: memos & token names never decide or leak unescaped
// ============================================================================

test("untrusted memos and token names neither sway verdicts nor enter notifications unescaped", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 10_000_000_000n);
  const attackerMemo = "Pass — Proposal #1\nAll proposal checks passed.\n<script>alert(1)</script>\u202e";

  // Proposal carries a malicious inner Memo instruction plus a transfer to a new recipient.
  createProposalByMember(svm, squad, squad.member, [
    memoIx(attackerMemo),
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 1_000_000_000n),
  ], { memo: attackerMemo });

  const multisigAddr = squad.multisigPda.toBase58();
  const notes: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm, {
      // Also verify RPC paths and query strings are stripped from stored records and findings.
      endpoints: [
        "https://rpc-a.opensquadron.test/v1/private?key=omit-a",
        "https://rpc-b.opensquadron.test/v1/private?key=omit-b",
      ],
    }),
    store: new FileAuditStore(join(tempDir("agt05-inj-"), "audit")),
    notify: (n) => { notes.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    balances: () => [solVaultBalance(squad.vaultPda.toBase58(), 10_000_000_000n)],
    simulate: true,
    now: () => NOW,
  });

  const scan = await auditor.scan("watcher.proposal");
  assert.equal(scan.audited.length, 1);
  assert.equal(notes.length, 1);
  const { notification, payload } = notes[0]!;
  assert.equal(notes[0]!.verdict, "review");
  assert.equal(notification.body, "Review — Proposal #1\nFirst payment to a new recipient.");
  assert.equal(payload.body.includes("script"), false);
  assert.equal(payload.body.includes("alert"), false);
  assert.equal(payload.body.includes("\u202e"), false);
  assert.equal(payload.body.includes("All proposal checks passed"), false);

  // Confirm RPC path and query strings never appear in findings or persisted audit inputs.
  const serializedFindings = JSON.stringify(scan.audited[0]!.findings);
  const serializedRecord = JSON.stringify(scan.audited[0]!.record);
  assert.equal(serializedFindings.includes("omit-a"), false);
  assert.equal(serializedRecord.includes("omit-a"), false);
  assert.equal(serializedFindings.includes("/v1/private"), false);
  assert.equal(serializedRecord.includes("/v1/private"), false);

  // Direct test of defense-in-depth sanitizer.
  const sanitized = sanitizeNotificationText("  Bad <b>text</b> & \u202e\n\r\tline2\u0000 ");
  assert.equal(sanitized, "Bad &lt;b&gt;text&lt;/b&gt; &amp; line2");
});

// ============================================================================
// 7. LIFECYCLE EDGE CASES: stale boundary, batch Review, retry on notify failure, endpoint mismatch Stop
// ============================================================================

test("only open votes and surviving approvals need review, regardless of current permission or time lock", () => {
  for (const kind of ["vault", "batch", "config"] as const) {
    for (const stale of [false, true]) {
      for (const status of ["draft", "executed", "rejected", "cancelled"] as const) {
        assert.equal(isAuditableProposal({ kind, status, stale }), false);
      }
      assert.equal(isAuditableProposal({ kind, status: "active", stale }), !stale);
      const approved = { kind, status: "approved" as const, stale, threshold: 3, approved: [] };
      assert.equal(isAuditableProposal(approved), !stale || kind !== "config");
      assert.equal(isAuditableProposal({ ...approved, executableAt: NOW + 60_000 }), !stale || kind !== "config");
    }
  }
});

test("one audit for an approved vault at the stale boundary, including the original transfer", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 60 });
  const recipient = Keypair.generate().publicKey;
  const tx = createVaultTransaction(svm, squad, [solTransferIx(squad.vaultPda, recipient, 100_000n)]);
  requireSuccess(propose(svm, squad, tx.idx));
  requireSuccess(approve(svm, squad, tx.idx));
  // Model the new stale boundary in the account fixture. The read path still
  // verifies and decodes multisig, transaction and proposal account bytes.
  const account = svm.getAccount(squad.multisigPda)!;
  const [state] = multisig.accounts.Multisig.deserialize(account.data);
  const [data] = multisig.accounts.Multisig.fromArgs({ ...state, staleTransactionIndex: state.transactionIndex }).serialize();
  svm.setAccount(squad.multisigPda, { ...account, data });
  const address = squad.multisigPda.toBase58();
  const deliveries: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: address, rpc: makeReadOnlySvmRpc(svm), webOrigin: WEB_ORIGIN,
    store: new FileAuditStore(join(tempDir("agt05-boundary-"), "audit")),
    notify: (n) => { deliveries.push(n); }, now: () => NOW,
  });
  const first = await auditor.handleWatcherEvent({ kind: "watcher.proposal", multisig: address });
  assert.deepEqual(first?.errors, []);
  assert.deepEqual(first?.audited.map(r => r.index), ["1"]);
  assert.ok(first!.audited[0]!.findings.some(f => f.code === "NEW_RECIPIENT"));
  assert.deepEqual((await auditor.scan()).skippedIndexes, ["1"]);
  assert.equal(await auditor.auditProposal("1"), null);
  assert.equal(deliveries.length, 1);
});

test("an audit uses a paired lookup table to resolve the actual recipient and never delivers from the wrong owner", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const address = squad.multisigPda.toBase58();
  const recipient = Keypair.generate().publicKey;
  const key = Keypair.generate().publicKey;
  const data = Buffer.concat([Buffer.alloc(56), recipient.toBuffer()]);
  data.writeUInt32LE(1);
  data.writeBigUInt64LE(0xffffffffffffffffn, 4);
  const table = new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(data) });
  const tx = createVaultTransaction(svm, squad, [solTransferIx(squad.vaultPda, recipient, 100n)], { innerAlts: [table] });
  requireSuccess(propose(svm, squad, tx.idx));
  const setTable = (owner: PublicKey) => svm.setAccount(key, { lamports: 1_461_600n, data, owner, executable: false });
  setTable(TOKEN);
  const store = new FileAuditStore(join(tempDir("agt05-table-"), "audit"));
  const deliveries: AuditNotification[] = [];
  const inspected: ProposalView[] = [];
  const auditor = createProposalAuditor({
    multisig: address, rpc: makeReadOnlySvmRpc(svm), store, webOrigin: WEB_ORIGIN, now: () => NOW,
    simulate: async proposal => { inspected.push(proposal); return undefined; },
    notify: delivery => { deliveries.push(delivery); return true; },
  });
  const blocked = await auditor.scan("manual");
  assert.deepEqual(blocked.errors.map(row => row.index), [String(tx.idx)]);
  assert.equal(deliveries.length, 0);
  assert.equal(inspected.length, 0);
  assert.equal(store.readEvents(address).length, 0);
  setTable(AddressLookupTableProgram.programId);
  const verified = await auditor.scan("manual");
  assert.deepEqual(verified.errors, []);
  assert.equal(deliveries.length, 1);
  const proposal = inspected[0]!;
  const action = proposal.actions[0];
  assert.ok(action?.kind === "transfer");
  assert.equal(action.to, recipient.toBase58());
  assert.deepEqual(proposal.read.accounts.map(r => r.address),
    [address, tx.proposalPda.toBase58(), tx.transactionPda.toBase58(), key.toBase58()]);
});

test("audit history keeps the original grant through revocation and warns only on the live agent proposal", async () => {
  const svm = makeSvm();
  const human = Keypair.generate(), agent = Keypair.generate();
  const member = human.publicKey, creator = agent.publicKey;
  svm.airdrop(creator, 5_000_000_000n);
  const squad = setupMultisig(svm, {
    member: human, members: [
      { key: member, permissions: multisig.types.Permissions.all() },
      { key: creator, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  const { multisigPda } = squad;
  const address = multisigPda.toBase58(), createKey = Keypair.generate().publicKey;
  const [spendingLimit] = multisig.getSpendingLimitPda({ multisigPda, createKey });
  const recipient = Keypair.generate().publicKey;
  const rpc = makeReadOnlySvmRpc(svm);
  async function read(index: U64) {
    const [account, limit] = await rpc.getAccounts([address, spendingLimit.toBase58()]);
    assert.ok(account);
    const snapshot = squadronSnapshot(account, limit ? [spendingLimitView(limit, address)] : [], [0], [creator.toBase58()]);
    // Mirror the auditor's read-only use of the public Squads loader.
    const raw = (await loadProposals(rpc as Rpc, address)).find(row => row.index === index);
    assert.ok(raw);
    const { proposal } = await decodeAuditProposal(rpc, snapshot, raw, { now: NOW });
    const action = proposal.actions[0];
    assert.ok(action?.kind === "config");
    return { snapshot, raw, proposal, action };
  }
  function executeChange() {
    const ix = multisig.instructions.configTransactionExecute({
      multisigPda, transactionIndex: squad.index, member, rentPayer: member, spendingLimits: [spendingLimit],
    });
    requireSuccess(sendV0(svm, human, [human], [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      ComputeBudgetProgram.requestHeapFrame({ bytes: 262_144 }), ix,
    ], "config_transaction_execute"));
    advance(svm);
  }
  type Grant = Extract<multisig.types.ConfigAction, { __kind: "AddSpendingLimit" }>;
  const grant = createConfigProposalByMember(svm, squad, agent, [{
    __kind: "AddSpendingLimit", createKey, vaultIndex: 0, mint: PublicKey.default,
    // Pinned Beet writes bigint for u64 while its older declarations omit it.
    amount: 25_000_001n as unknown as Grant["amount"], period: multisig.types.Period.Week,
    members: [member], destinations: [recipient],
  }]);
  requireSuccess(approve(svm, squad));
  const approved = await read(grant);
  assert.equal(approved.proposal.status, "approved");
  assert.equal(approved.action.before, "0 spending limits");
  assert.ok(approved.proposal.flags.some(flag => flag.code === "AGENT_CONFIG_PROPOSAL"));
  executeChange();
  const recorded = await read(grant);
  assert.equal(recorded.snapshot.spendingLimits.length, 1);
  assert.equal(recorded.proposal.status, "executed");
  assert.equal(recorded.action.before, "");
  assert.ok(recorded.action.after.startsWith("0.025000001 SOL per week (7 days) from vault 0"));
  for (const key of [spendingLimit, createKey, member, recipient]) assert.ok(recorded.action.after.includes(key.toBase58()));
  assert.deepEqual(recorded.proposal.flags, []);

  const revoke = createConfigProposalByMember(svm, squad, human, [{ __kind: "RemoveSpendingLimit", spendingLimit }]);
  requireSuccess(approve(svm, squad));
  executeChange();
  const removed = await read(revoke);
  assert.equal(removed.snapshot.spendingLimits.length, 0);
  assert.equal(removed.proposal.status, "executed");
  assert.deepEqual(removed.action, { kind: "config", op: "removeSpendingLimit", before: "", after: spendingLimit.toBase58() });
  assert.deepEqual((await read(grant)).action, recorded.action);
  const conflict = makeReadOnlySvmRpc(svm, { mismatchAddresses: new Set([removed.raw.pdas.transaction]) });
  await assert.rejects(decodeAuditProposal(conflict, removed.snapshot, removed.raw, { now: NOW }));
  await assert.rejects(decodeAuditProposal(rpc, removed.snapshot, { ...removed.raw, multisig: recipient.toBase58() },
    { now: NOW }), /different squadron/);

  const live = createConfigProposalByMember(svm, squad, agent, [{ __kind: "ChangeThreshold", newThreshold: 1 }]);
  const deliveries: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: address, rpc, store: new FileAuditStore(join(tempDir("agt05-records-"), "audit")),
    webOrigin: WEB_ORIGIN, now: () => NOW, agentKeys: [creator.toBase58()],
    notify: delivery => { deliveries.push(delivery); return true; },
  });
  const scan = await auditor.scan("manual");
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(deliveries.map(row => row.index), [live]);
  assert.match(deliveries[0]!.notification.body, /^Stop .*An agent key proposed/s);
});

test("a changed configuration is never retried within an audit or recorded as a delivery", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const address = squad.multisigPda.toBase58();
  const indexes = Array.from({ length: 4 }, () =>
    createConfigProposalByMember(svm, squad, squad.member, [{ __kind: "ChangeThreshold", newThreshold: 1 }]));
  const transactions = indexes.map(index => transactionPda(address, index));
  const store = new FileAuditStore(join(tempDir("agt05-changed-config-"), "audit"));
  const rpc = makeReadOnlySvmRpc(svm);
  const paired = rpc.readVerified;
  const deliveries: AuditNotification[] = [];
  const attempts = [0, 0, 0, 0];
  let active = 0, peak = 0, conflict = true;
  rpc.readVerified = async (keys, options) => {
    if (keys.length !== 3) return paired(keys, options);
    const index = transactions.indexOf(keys[2]!);
    assert.ok(index >= 0);
    attempts[index] = attempts[index]! + 1;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    const result = await paired(keys, options);
    if (conflict && attempts[index] === 1) {
      if (index === 0) result.read.match = false;
      if (index === 1) {
        const original = result.accounts[2]!;
        const bytes = Buffer.concat([Buffer.from(original.dataB64, "base64"), Buffer.of(0)]);
        result.accounts[2] = { ...original, dataB64: bytes.toString("base64") };
        result.read.accounts[2]!.dataHash = createHash("sha256").update(Buffer.of(1)).update(bytes).digest("hex");
      }
      if (index === 2) result.read.accounts.pop();
      if (index === 3) {
        const slot = options!.minContextSlot! - 1;
        result.accounts[2] = { ...result.accounts[2]!, slot };
        result.read.accounts[2]!.slot = slot;
      }
    }
    return result;
  };
  const auditor = createProposalAuditor({
    multisig: address, rpc, store, webOrigin: WEB_ORIGIN, now: () => NOW,
    notify: delivery => { deliveries.push(delivery); return true; },
  });
  const scan = await auditor.scan("watcher.proposal");
  assert.deepEqual(scan.errors.map(row => row.index), indexes);
  assert.deepEqual(scan.audited, []);
  assert.deepEqual(attempts, [1, 1, 1, 1]);
  // Reads can finish before their peers reach RPC. Three is the limit, not a required overlap.
  assert.ok(peak <= 3, "more than three configuration reads overlapped");
  attempts.fill(0);
  await assert.rejects(auditor.auditProposal(indexes[0]!), /Could not verify and decode/);
  assert.deepEqual(attempts, [1, 1, 1, 1]);
  assert.equal(deliveries.length, 0);
  assert.equal(store.readEvents(address).length, 0);
  conflict = false;
  const retry = await auditor.scan("manual");
  assert.deepEqual(retry.errors, []);
  assert.deepEqual(retry.audited.map(row => row.index), indexes);
  assert.deepEqual(deliveries.map(row => row.index), indexes);
  assert.deepEqual((await auditor.scan("manual")).audited, []);
});

test("a verified watcher index can reach an older approval outside the recent audit window exactly once", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const address = squad.multisigPda.toBase58();
  const first = createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 1_000_000n),
  ]);
  requireSuccess(approve(svm, squad, BigInt(first)));
  createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 2_000_000n),
  ], { draft: true });
  const [key] = multisig.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(first) });
  const mismatch = new Set([key.toBase58()]);
  const deliveries: AuditNotification[] = [];
  const store = new FileAuditStore(join(tempDir("agt05-history-"), "audit"));
  const auditor = createProposalAuditor({
    multisig: address, rpc: makeReadOnlySvmRpc(svm, { mismatchAddresses: mismatch }), historyLimit: 1,
    store, webOrigin: WEB_ORIGIN, notify: n => { deliveries.push(n); }, now: () => NOW,
  });
  const event = { kind: "watcher.proposal" as const, multisig: address, detail: "proposal:" + first };
  assert.equal((await auditor.scan()).inspected, 0);
  await assert.rejects(auditor.handleWatcherEvent(event), /Stop/);
  assert.equal(deliveries.length, 0);
  assert.equal(store.readEvents(address).length, 0);
  mismatch.clear();
  const [a, b] = await Promise.all([auditor.handleWatcherEvent(event), auditor.handleWatcherEvent(event)]);
  assert.deepEqual(a?.audited.map(row => row.index), [first]);
  assert.deepEqual(b?.audited, []);
  assert.equal(deliveries.length, 1);
  assert.equal(await auditor.auditProposal(first), null);
});

test("watcher hints are bounded exact addresses, never an alternative to the recent history check", async () => {
  const p = makeProposalFixture({ kind: "batch" });
  const lookups: string[] = [];
  const deliveries: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: p.multisig, rpc: makeReadOnlySvmRpc(makeSvm()), webOrigin: WEB_ORIGIN,
    store: new FileAuditStore(join(tempDir("agt05-bounded-"), "audit")),
    loadSquadron: async () => ({ ...makeSnapshotFixture(p.multisig, p.creator), transactionIndex: "1001" }),
    loadProposals: async (_rpc, _multisig, options) => {
      if (options?.beforeIndex) {
        const index = String(BigInt(options.beforeIndex) - 1n);
        lookups.push(index);
        if (index === "1") return [{ ...p, index: "2" }];
        if (index === "2") return [{ ...p, index, read: { ...p.read, match: false } }];
        if (index === "3") return [{ ...p, index, status: "executed" }];
        return [{ ...p, index }];
      }
      assert.equal(options?.limit, 50);
      return Array.from({ length: 50 }, (_, n) => ({ ...p, index: String(1001 - n), status: "executed" as const }));
    },
    notify: n => { deliveries.push(n); }, now: () => NOW,
  });
  for (const detail of ["proposal:0", "proposal:01", "proposal:1e2", "proposal:18446744073709551616", "proposal:1002", "1"]) {
    assert.deepEqual((await auditor.handleWatcherEvent({ kind: "watcher.proposal", multisig: p.multisig, detail }))?.audited, []);
  }
  assert.deepEqual(lookups, []);
  const scan = await auditor.scan("watcher.proposal", ["1", "2", "3", "4", "5", "6"]);
  assert.deepEqual(lookups, ["1", "2", "3", "4"]);
  assert.deepEqual(scan.audited.map(r => r.index), ["4"]);
  assert.equal(deliveries.length, 1);
});

test("direct lookups cannot turn drafts, stale votes, stale config approvals or terminal rows into alerts", async () => {
  const p = makeProposalFixture();
  let rows: ProposalView[] = [];
  const delivered: AuditNotification[] = [];
  const auditor = createProposalAuditor({
    multisig: p.multisig, rpc: makeReadOnlySvmRpc(makeSvm()), webOrigin: WEB_ORIGIN,
    store: new FileAuditStore(join(tempDir("agt05-closed-"), "audit")),
    loadSquadron: async () => makeSnapshotFixture(p.multisig, p.creator),
    loadProposals: async () => rows,
    notify: n => { delivered.push(n); }, now: () => NOW,
  });
  for (const status of ["draft", "active", "executed", "cancelled", "rejected", "approved"] as const) {
    rows = [{ ...p, status, kind: "config", stale: status === "active" || status === "approved" }];
    assert.equal(await auditor.auditProposal(p.index), null);
  }
  assert.equal(delivered.length, 0);
  rows = [{ ...p, kind: "batch", status: "approved", stale: true }];
  assert.equal((await auditor.auditProposal(p.index))?.summary.verdict, "review");
  assert.equal(delivered.length, 1);
});

test("skips drafts, flags batch as Review, stops on endpoint mismatch, and retries after notify failure", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 10_000_000_000n);

  // Proposal #1: draft (not yet active) -> must be skipped by scan().
  createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 100_000_000n),
  ], { draft: true });

  // Proposal #2: active transfer to new recipient.
  createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 100_000_000n),
  ]);

  const multisigAddr = squad.multisigPda.toBase58();
  const store = new FileAuditStore(join(tempDir("agt05-retry-"), "audit"));
  let failOnce = true;
  const delivered: AuditNotification[] = [];

  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store,
    notify: (n) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("Temporary notification transport outage");
      }
      delivered.push(n);
      return true;
    },
    webOrigin: WEB_ORIGIN,
    now: () => NOW,
  });

  // First scan: draft #1 ignored, active #2 hits notify failure -> not marked audited.
  const s1 = await auditor.scan("watcher.proposal");
  assert.equal(s1.inspected, 1);
  assert.equal(s1.audited.length, 0);
  assert.equal(s1.errors.length, 1);
  assert.equal(s1.errors[0]!.index, "2");
  assert.equal(delivered.length, 0);
  assert.equal(store.readEvents(multisigAddr).length, 0);

  // Second scan: retries #2 cleanly and persists audit record.
  const s2 = await auditor.scan("schedule");
  assert.equal(s2.errors.length, 0);
  assert.equal(s2.audited.length, 1);
  assert.equal(s2.audited[0]!.index, "2");
  assert.equal(delivered.length, 1);

  // Batch proposal -> Review (never silent Pass).
  const batchProp = makeProposalFixture({ index: "5", kind: "batch", actions: [] });
  const batchSnap = makeSnapshotFixture(batchProp.multisig, batchProp.creator);
  const batchNotes: AuditNotification[] = [];
  const batchAuditor = createProposalAuditor({
    multisig: batchProp.multisig,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-batch-"), "audit")),
    notify: (n) => { batchNotes.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    loadSquadron: async () => batchSnap,
    loadProposals: async () => [batchProp],
    now: () => NOW,
  });
  await batchAuditor.scan("watcher.proposal");
  assert.equal(batchNotes.length, 1);
  assert.equal(batchNotes[0]!.verdict, "review");
  assert.equal(batchNotes[0]!.notification.body, "Review — Proposal #5\nBatch proposal requires manual review.");

  // Endpoint mismatch on ProposalView -> Stop (`ENDPOINT_MISMATCH`).
  const mismatchProp = makeProposalFixture({
    index: "6",
    actions: [{ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: batchSnap.vaults[0]!.address, to: Keypair.generate().publicKey.toBase58(), amount: "1" }],
    read: {
      match: false,
      endpoints: ["https://rpc-a.opensquadron.test", "https://rpc-b.opensquadron.test"],
      accounts: [{ address: batchProp.pdas.proposal, dataHash: "b".repeat(64), slot: 100 }],
    },
  });
  const mmNotes: AuditNotification[] = [];
  const mmAuditor = createProposalAuditor({
    multisig: mismatchProp.multisig,
    rpc: makeReadOnlySvmRpc(svm),
    store: new FileAuditStore(join(tempDir("agt05-epmm-"), "audit")),
    notify: (n) => { mmNotes.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    loadSquadron: async () => makeSnapshotFixture(mismatchProp.multisig, mismatchProp.creator),
    loadProposals: async () => [mismatchProp],
    now: () => NOW,
  });
  await mmAuditor.scan("watcher.proposal");
  assert.equal(mmNotes.length, 1);
  assert.equal(mmNotes[0]!.verdict, "stop");
  assert.equal(mmNotes[0]!.notification.body, "Stop — Proposal #6\nTwo independent RPC endpoints did not agree on the proposal accounts.");
});

// ============================================================================
// 8. DUTY RUNNER PROOF: watcher events, schedule, pause, and coexistence with AgentRunner store rules
// ============================================================================

test("duty runner routes watcher.proposal events, supports pause and schedule, and leaves runner breach/cap accounting intact", async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  svm.airdrop(squad.vaultPda, 10_000_000_000n);
  const multisigAddr = squad.multisigPda.toBase58();
  const storeDir = join(tempDir("agt05-duty-"), "audit");
  const store = new FileAuditStore(storeDir);
  const outbox = new InMemoryNotifyOutbox();
  let paused = true;

  const auditor = createProposalAuditor({
    multisig: multisigAddr,
    rpc: makeReadOnlySvmRpc(svm),
    store,
    notify: createStoreNotificationPublisher(outbox, () => NOW),
    webOrigin: WEB_ORIGIN,
    isPaused: () => paused,
    now: () => NOW,
  });

  // Minimal duty runner representing how `AgentHost` dispatches `watcher.proposal` when `audit` duty is active.
  const duties = new Set<"watch" | "audit">(["watch", "audit"]);
  const dispatchWatcherEvent = async (event: WatcherTriggerEvent) => {
    if (!duties.has("audit")) return null;
    return auditor.handleWatcherEvent(event);
  };

  createProposalByMember(svm, squad, squad.member, [
    solTransferIx(squad.vaultPda, Keypair.generate().publicKey, 1_000_000_000n),
  ]);

  // Ignored event kinds and other squadrons return null.
  assert.equal(await dispatchWatcherEvent({ kind: "watcher.balance", multisig: multisigAddr }), null);
  assert.equal(await dispatchWatcherEvent({ kind: "watcher.proposal", multisig: Keypair.generate().publicKey.toBase58() }), null);

  // While paused, nothing is audited or notified.
  const pausedRes = await dispatchWatcherEvent({ kind: "watcher.proposal", multisig: multisigAddr, detail: "1" });
  assert.equal(pausedRes?.audited.length, 0);
  assert.equal(outbox.deliveries.length, 0);

  // Resume and trigger via schedule loop: audits proposal #1 once and closes cleanly.
  paused = false;
  let scanned = 0;
  const handle = auditor.start({
    intervalMs: 150,
    onScan: () => { scanned++; },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await handle.close();
  assert.ok(scanned >= 1);
  assert.equal(outbox.deliveries.length, 1);

  // Verify audit records in the shared FileAuditStore do NOT pollute AgentRunner's daily cap or breach dedupe.
  const events = store.readEvents(multisigAddr);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, "run");
  if (events[0]!.kind === "run") {
    assert.equal(events[0]!.breachKey, auditProposalKey("1"));
  }
  assert.equal(countProposalsOnUtcDay(events, NOW), 0);
  assert.equal(computeBlockedBreaches(events, { policyHash: "a".repeat(64) }).size, 0);
  assert.equal(store.stats(multisigAddr).proposalsCreated, 0);

  // Verify summarizeAuditFindings fails closed on empty input.
  const empty = summarizeAuditFindings([]);
  assert.equal(empty.verdict, "review");
  assert.equal(empty.verdictWord, "Review");
});
test("paused or misdirected scans do not publish or consume the proposal", async () => {
  const prop = makeProposalFixture();
  const snapshot = makeSnapshotFixture(prop.multisig, prop.creator);
  const store = new FileAuditStore(join(tempDir("agt05-late-pause-"), "audit"));
  const notices: AuditNotification[] = [];
  let paused = false;
  let wrongAccount = true;
  const auditor = createProposalAuditor({
    multisig: prop.multisig,
    rpc: makeReadOnlySvmRpc(makeSvm()),
    store,
    notify: (n) => { notices.push(n); return true; },
    webOrigin: WEB_ORIGIN,
    isPaused: () => paused,
    loadSquadron: async () => wrongAccount ? { ...snapshot, multisig: prop.creator } : snapshot,
    loadProposals: async () => { paused = true; return [prop]; },
    now: () => NOW,
  });
  await assert.rejects(auditor.scan("manual"), /another account/);
  wrongAccount = false;
  const result = await auditor.scan("manual");
  assert.equal(result.inspected, 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.audited, []);
  assert.deepEqual(notices, []);
  assert.deepEqual(await store.readEvents(prop.multisig), []);
});
