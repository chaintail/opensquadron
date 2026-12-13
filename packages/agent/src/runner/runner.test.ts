/**
 * Offline runner tests on `@opensquadron/testkit` (real LiteSVM with the Squads v4 program):
 * - AGT-02 acceptance: breached fixture treasury gets exactly one proposal across three runs (including
 *   restart), with memo `agent:<runId>` and stored `AgentRunRecord`s in the append-only audit store.
 * - Permission gate: refuses to start or run if the agent key holds Vote, Execute, or a spending limit.
 * - Mid-way cut-off crash safety: an interrupted run never produces a second proposal on the next run.
 * - Per-day cap across restarts and UTC day rollovers.
 * - Guard refusal, no-CoinGecko advised mode, policy signature verification, schedule, watcher triggers,
 *   concurrent serialization, tranche progression after execution, and index-collision retry.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type {
  AccountInfo, Address, InnerPlan, MarketData, PreparedTx, Rpc, Sig, SignatureStatus,
  SquadronSnapshot, ValuedBalance,
} from "@opensquadron/contracts";
import { AgentRunRecordSchema, agentMemo } from "@opensquadron/contracts/agentic";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { policySigningMessage, preparePolicy } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";
import { fromRaw } from "@opensquadron/risk";
import { accountFilters, loadSquadron } from "@opensquadron/squads";
import {
  SQUADS_PROGRAM_ID, parseTransaction, squadsInstructionName,
} from "@opensquadron/txcheck";
import {
  advance, approve, createVaultTransaction, execute, makeSvm, propose, requireSuccess,
  sendV0, setupMultisig, systemTransferData,
} from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import type { AgentSigner } from "../guard/server.ts";
import { USDC_MINT, WRAPPED_SOL_MINT } from "../tools/index.ts";
import type { SwapPlanRequest, TreasurySource } from "../tools/index.ts";
import {
  AgentPermissionError,
  DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS,
  DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES,
  FileAuditStore,
  MAX_VERIFIED_READ_ACCOUNTS,
  checkBlockHeightExpiry,
  classifyClosedProposal,
  computeBlockedBreaches,
  computeInputsHash,
  createAgentRunner,
  executeLookupCursorMap,
  observedProposalMap,
  readVerifiedChunked,
  signerFromAgentSigner,
  trackedProposalIndexes,
  verifyOnChainAgentPermissions,
} from "./server.ts";
import type {
  AgentRunnerNotification, AuditEvent, BlockHeightReading, ExecuteLookupCursor, ExecuteSignatureLookupHint,
} from "./server.ts";

const NOW = 1_765_000_000_000;
const DAY_MS = 86_400_000;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();
const THIN_MINT = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (3 * 31 + i * 7) % 256)).toBase58();
const THIN_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (5 * 31 + i * 7) % 256)).toBase58();

const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "agt02-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

interface EdWallet {
  keypair: Keypair;
  address: Address;
  signMessage(message: string): Sig;
  signer(): AgentSigner;
}

function makeWallet(): EdWallet {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  const address = keypair.publicKey.toBase58();
  return {
    keypair,
    address,
    signMessage(message: string): Sig {
      return base58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
    signer(): AgentSigner {
      return { address, sign: async (bytes) => edSign(null, bytes, privateKey) };
    },
  };
}

interface LocalRpcHarness {
  rpc: Rpc;
  sent: { sig: Sig; txB64: string }[];
  statuses: Map<Sig, SignatureStatus>;
  failReadMismatch: boolean;
}

/** Full local two-endpoint RPC backed by LiteSVM for offline acceptance and failure testing. */
function makeLocalRpc(svm: Svm): LocalRpcHarness {
  const sent: { sig: Sig; txB64: string }[] = [];
  const statuses = new Map<Sig, SignatureStatus>();
  const harness: LocalRpcHarness = {
    sent,
    statuses,
    failReadMismatch: false,
    rpc: null as unknown as Rpc,
  };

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

  harness.rpc = {
    endpoint: "http://local-rpc-1.test",
    async getAccount(address) {
      return readAccount(address);
    },
    async getAccounts(addresses) {
      return addresses.map(readAccount);
    },
    async readVerified(addresses) {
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
      return {
        accounts,
        read: {
          accounts: receipts,
          endpoints: ["http://local-rpc-1.test", "http://local-rpc-2.test"],
          match: !harness.failReadMismatch,
        },
      };
    },
    async getProgramAccounts(_programId, filters) {
      const spendingLimitFilter = accountFilters("SpendingLimit")[0]!;
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in spendingLimitFilter && first.memcmp.bytesB58 === spendingLimitFilter.memcmp.bytesB58) {
        return [];
      }
      // Force fallback to deterministic PDA index walk in loadProposals (works cleanly on LiteSVM).
      throw new Error("Proposal GPA disabled on local harness");
    },
    async getLatestBlockhash() {
      return {
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 999_999_999,
        slot: Number(svm.getClock().slot),
      };
    },
    async simulate(txB64) {
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, "base64"));
        const meta = result.meta();
        return {
          err: "err" in result ? result.toString() : null,
          logs: meta.logs(),
          unitsConsumed: Math.max(1, Number(meta.computeUnitsConsumed())),
          slot: Number(svm.getClock().slot),
        };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
    async send(txB64) {
      const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
      const sigBytes = tx.signatures[0];
      if (!sigBytes) throw new Error("Missing transaction signature");
      const sig = base58(sigBytes);
      const result = svm.sendTransaction(tx);
      const slot = Number(svm.getClock().slot);
      advance(svm);
      if ("err" in result) {
        statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: result.toString() });
        throw new Error(`Send failed: ${result.toString()}`);
      }
      sent.push({ sig, txB64 });
      statuses.set(sig, { signature: sig, slot, confirmationStatus: "confirmed", err: null });
      return sig;
    },
    async getSignatureStatuses(sigs) {
      return sigs.map((s) => statuses.get(s) ?? null);
    },
  };

  return harness;
}

/** Extracts the Squads memo argument from a signed proposal-create transaction's wire bytes. */
function extractCreateMemo(txB64: string): string | null {
  const parsed = parseTransaction(Uint8Array.from(Buffer.from(txB64, "base64")));
  for (let i = 0; i < parsed.message.instructions.length; i++) {
    const ix = parsed.message.instructions[i]!;
    if (parsed.message.staticKeys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const name = squadsInstructionName(ix.data);
    if (name === "vault_transaction_create" || name === "vault_transaction_create_from_buffer") {
      // Borsh layout: 8-byte discriminator, u8 vaultIndex, u8 ephemeralSigners, u32 LE msgLen + msg, Option<String> memo.
      const buf = Buffer.from(ix.data);
      const msgLen = buf.readUInt32LE(10);
      const optOffset = 14 + msgLen;
      if (buf[optOffset] === 0) return null;
      assert.equal(buf[optOffset], 1);
      const memoLen = buf.readUInt32LE(optOffset + 1);
      return buf.subarray(optOffset + 5, optOffset + 5 + memoLen).toString("utf8");
    }
  }
  return null;
}

async function signedPolicy(multisigAddr: Address, signer: EdWallet, overrides: Partial<PolicyBody> = {}): Promise<Policy> {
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

function coSignPolicy(multisigAddr: Address, policy: Pick<Policy, "version" | "hash">, signer: EdWallet): PolicySignature {
  return {
    signedBy: signer.address,
    sig: signer.signMessage(policySigningMessage(multisigAddr, policy)),
  };
}

function makeCoinGecko(nowRef: () => number): MarketData {
  const prices: Record<string, string> = { SOL: "150", [USDC_MINT]: "1", [THIN_MINT]: "0.02" };
  const reserves: Record<string, string> = { [WRAPPED_SOL_MINT]: "40000000", [THIN_MINT]: "400000" };
  return {
    id: "coingecko",
    attribution: { text: "Powered by CoinGecko API", url: "https://www.coingecko.com/en/api/" },
    async prices(mints) {
      const t = nowRef();
      const out: Record<string, { value: string; source: "coingecko"; observedAt: number; sourceAt: number; stale: boolean; endpoint: string }> = {};
      for (const mint of mints) {
        const value = prices[mint];
        if (value !== undefined) {
          out[mint] = { value, source: "coingecko", observedAt: t, sourceAt: t - 5_000, stale: false, endpoint: "/api/v3/simple/price" };
        }
      }
      return out;
    },
    async pools(mint) {
      const reserve = reserves[mint];
      if (reserve === undefined) return [];
      return [{
        pool: mint === THIN_MINT ? THIN_POOL : SOL_POOL,
        dex: "raydium",
        baseMint: mint,
        quoteMint: USDC_MINT,
        reserveUsd: reserve,
        volume24hUsd: "1000000",
        source: "coingecko",
        observedAt: nowRef() - 5_000,
      }];
    },
    async history() { return []; },
    async tokenInfo() { return { flags: [] }; },
  };
}

/** Deterministic local swap planner producing a Squads-compatible vault transfer instruction representing the swap. */
function makeSwapPlanner() {
  const requests: SwapPlanRequest[] = [];
  const planner = async (r: SwapPlanRequest): Promise<InnerPlan> => {
    requests.push(r);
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
  };
  return { planner, requests };
}

interface SquadronFixture {
  svm: Svm;
  rpcHarness: LocalRpcHarness;
  squad: TestMultisig;
  multisigAddr: Address;
  vault0: Address;
  human1: EdWallet;
  human2: EdWallet;
  agent: EdWallet;
  source(balances: ValuedBalance[]): TreasurySource;
  onChainTransactionIndex(): bigint;
  onChainProposalStatus(index: bigint): string | null;
}

function setupSquadron(options: {
  agentPermissions?: multisig.types.Permission[];
  threshold?: number;
  timeLock?: number;
} = {}): SquadronFixture {
  const svm = makeSvm();
  const human1 = makeWallet();
  const human2 = makeWallet();
  const agent = makeWallet();
  const agentPerms = options.agentPermissions ?? [multisig.types.Permission.Initiate];
  const squad = setupMultisig(svm, {
    member: human1.keypair,
    threshold: options.threshold ?? 2,
    timeLock: options.timeLock ?? 60,
    members: [
      { key: human1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: human2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      ...(agentPerms.length > 0
        ? [{ key: agent.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions(agentPerms) }]
        : []),
    ],
  });
  svm.airdrop(agent.keypair.publicKey, 1_000_000_000n);
  svm.airdrop(human2.keypair.publicKey, 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpcHarness = makeLocalRpc(svm);
  const multisigAddr = squad.multisigPda.toBase58();
  const vault0 = squad.vaultPda.toBase58();

  return {
    svm,
    rpcHarness,
    squad,
    multisigAddr,
    vault0,
    human1,
    human2,
    agent,
    source(balances: ValuedBalance[]): TreasurySource {
      return {
        async snapshot(addr) {
          return loadSquadron(rpcHarness.rpc, addr, { agentKeys: [agent.address] });
        },
        async balances() {
          return balances.map((b) => ({ ...b }));
        },
        async positions() {
          return [];
        },
      };
    },
    onChainTransactionIndex() {
      const account = svm.getAccount(squad.multisigPda)!;
      return BigInt(multisig.accounts.Multisig.deserialize(account.data)[0].transactionIndex.toString());
    },
    onChainProposalStatus(index: bigint) {
      const [pda] = multisig.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: index });
      const account = svm.getAccount(pda);
      return account ? multisig.accounts.Proposal.deserialize(account.data)[0].status.__kind : null;
    },
  };
}

function thinBreachBalances(vault0: Address): ValuedBalance[] {
  // 400 SOL ($60k) + 100k USDC ($100k) + 7M THIN ($140k) -> THIN is 46.67% > 40%, runway = 10 mo >= 6 mo.
  return [
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "400000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "100000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: THIN_MINT, symbol: "THIN", decimals: 5 }, amount: "700000000000" },
  ];
}

function multiBreachBalances(vault0: Address): ValuedBalance[] {
  // Low USDC ($50k -> 2.5 mo runway < 6 mo) + heavy SOL ($150k -> 50% > 40%) + THIN ($100k -> 33%).
  return [
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "1000000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "50000000000" },
    { holder: "vault", vaultIndex: 0, owner: vault0, asset: { mint: THIN_MINT, symbol: "THIN", decimals: 5 }, amount: "500000000000" },
  ];
}

test("AGT-02 acceptance: breached fixture treasury gets exactly one proposal across three runs (with restart), memo agent:<runId>, and stored AgentRunRecord", async () => {
  const fx = setupSquadron();
  const auditDir = join(tempDir("agt02-acc-"), "audit");
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  const notifications: AgentRunnerNotification[] = [];
  let now = NOW;

  const makeRunner = () => createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    onNotify: (n) => { notifications.push(n); },
    now: () => now,
  });

  // Run 1: creates proposal #1 with memo `agent:<runId>`.
  const runner1 = makeRunner();
  await runner1.verifyStart();
  const r1 = await runner1.run("schedule");
  assert.ok(r1);
  AgentRunRecordSchema.parse(r1);
  assert.equal(r1.status, "proposed");
  assert.equal(r1.chosen?.by, "rule");
  assert.equal(r1.proposal?.index, "1");
  assert.equal(r1.inputsHash, computeInputsHash(r1.inputs));
  assert.equal(r1.policyHash, pol.hash);
  assert.equal(fx.onChainTransactionIndex(), 1n);
  assert.equal(fx.onChainProposalStatus(1n), "Active");
  assert.equal(fx.rpcHarness.sent.length, 1);
  assert.equal(fx.rpcHarness.sent[0]!.sig, r1.proposal.sig);
  assert.equal(extractCreateMemo(fx.rpcHarness.sent[0]!.txB64), agentMemo(r1.runId));
  assert.equal(r1.options.find((o) => o.id === r1.chosen!.id)?.plan.memo, `agent:${r1.runId}`);

  // Run 2 (same instance): deduped on breach key.
  now += 30_000;
  const r2 = await runner1.run("schedule");
  assert.ok(r2);
  AgentRunRecordSchema.parse(r2);
  assert.equal(r2.status, "advised");
  assert.equal(r2.proposal, undefined);

  // Run 3 (fresh runner + fresh FileAuditStore simulating restart): still deduped on breach key.
  now += 30_000;
  const runnerAfterRestart = makeRunner();
  const r3 = await runnerAfterRestart.run("runNow");
  assert.ok(r3);
  AgentRunRecordSchema.parse(r3);
  assert.equal(r3.status, "advised");
  assert.equal(r3.proposal, undefined);

  // Exactly one proposal on chain across all three runs.
  assert.equal(fx.onChainTransactionIndex(), 1n);
  assert.equal(fx.rpcHarness.sent.length, 1);
  assert.equal(notifications.filter((n) => n.type === "agent.proposal").length, 1);

  // Verify append-only store permissions, persistence, newest-first listing and pagination.
  const store = new FileAuditStore(auditDir);
  assert.equal(statSync(auditDir).mode & 0o077, 0);
  const file = join(auditDir, `${fx.multisigAddr}.jsonl`);
  assert.equal(statSync(file).mode & 0o077, 0);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 4); // 1 attempt + 3 run records

  const listed = store.listRuns(fx.multisigAddr);
  assert.deepEqual(listed.map((r) => r.runId), [r3.runId, r2.runId, r1.runId]);
  assert.deepEqual(store.listRuns(fx.multisigAddr, { limit: 1, before: r3.runId }).map((r) => r.runId), [r2.runId]);
  assert.deepEqual(store.getRun(fx.multisigAddr, r1.runId), r1);
  assert.deepEqual(store.stats(fx.multisigAddr), { lastRunId: r3.runId, lastRunAt: r3.at, proposalsCreated: 1 });
});

test("runner refuses to start or run when on-chain agent permissions include Vote or Execute or when absent", async () => {
  for (const [label, perms, expectedCode] of [
    ["Initiate + Vote", [multisig.types.Permission.Initiate, multisig.types.Permission.Vote], "AGENT_OVERPRIVILEGED"],
    ["Initiate + Execute", [multisig.types.Permission.Initiate, multisig.types.Permission.Execute], "AGENT_OVERPRIVILEGED"],
    ["All permissions", [multisig.types.Permission.Initiate, multisig.types.Permission.Vote, multisig.types.Permission.Execute], "AGENT_OVERPRIVILEGED"],
    ["Vote only", [multisig.types.Permission.Vote], "AGENT_OVERPRIVILEGED"],
    ["Not a member", [], "AGENT_NOT_MEMBER"],
  ] as const) {
    const fx = setupSquadron({ agentPermissions: [...perms] });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1);
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => NOW),
      swap: makeSwapPlanner().planner,
      store: new FileAuditStore(join(tempDir("agt02-perm-"), "audit")),
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => NOW,
    });
    await assert.rejects(
      runner.verifyStart(),
      (e: unknown) => e instanceof AgentPermissionError && e.code === expectedCode,
      label,
    );
    await assert.rejects(
      runner.start({ intervalMs: 500 }),
      (e: unknown) => e instanceof AgentPermissionError && e.code === expectedCode,
      label,
    );
    await assert.rejects(
      runner.run("runNow"),
      (e: unknown) => e instanceof AgentPermissionError && e.code === expectedCode,
      label,
    );
    assert.equal(fx.rpcHarness.sent.length, 0, label);
  }
});

test("runner refuses to run when the agent key is authorized on a spending limit or RPC endpoints disagree", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  const baseSource = fx.source(thinBreachBalances(fx.vault0));
  const runnerWithLimit = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: {
      ...baseSource,
      async snapshot(m) {
        const snap = await baseSource.snapshot(m);
        return {
          ...snap,
          spendingLimits: [{
            address: Keypair.generate().publicKey.toBase58(),
            vaultIndex: 0,
            mint: "SOL",
            amount: "1000000",
            remaining: "1000000",
            period: "day",
            members: [fx.agent.address],
            destinations: [],
          }],
        };
      },
    },
    policy: () => pol,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(join(tempDir("agt02-limit-"), "audit")),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW,
  });
  await assert.rejects(
    runnerWithLimit.verifyStart(),
    (e: unknown) => e instanceof AgentPermissionError && e.code === "AGENT_SPENDING_LIMIT",
  );

  // Two-endpoint mismatch refuses to start.
  fx.rpcHarness.failReadMismatch = true;
  const runnerMismatch = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: baseSource,
    policy: () => pol,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(join(tempDir("agt02-mismatch-"), "audit")),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW,
  });
  await assert.rejects(runnerMismatch.verifyStart(), /disagree/);
});

test("mid-way cut-off after proposal lands on chain (before AgentRunRecord is appended) never produces a second proposal on restart", async () => {
  const fx = setupSquadron();
  const auditDir = join(tempDir("agt02-crash-after-send-"), "audit");
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  let now = NOW;

  const crashedRunner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
    hooks: {
      afterProposalSent() {
        throw new Error("Simulated abrupt process termination after chain confirmation");
      },
    },
  });

  await assert.rejects(crashedRunner.run("schedule"), /Simulated abrupt process termination/);
  assert.equal(fx.onChainTransactionIndex(), 1n);
  assert.equal(fx.rpcHarness.sent.length, 1);

  // Restart with a clean runner reading the same append-only file.
  now += 10_000;
  const restarted = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  const next = await restarted.run("schedule");
  assert.ok(next);
  assert.equal(next.status, "advised");
  assert.equal(next.proposal, undefined);
  assert.equal(fx.onChainTransactionIndex(), 1n);
  assert.equal(fx.rpcHarness.sent.length, 1);
});

test("mid-way cut-off right after persisting attempt (before signing/sending) fails closed on the next run", async () => {
  const fx = setupSquadron();
  const auditDir = join(tempDir("agt02-crash-before-send-"), "audit");
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  let now = NOW;

  const crashed = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
    hooks: {
      afterAttemptPersisted() {
        throw new Error("Simulated process kill mid-run");
      },
    },
  });

  await assert.rejects(crashed.run("schedule"), /Simulated process kill/);
  assert.equal(fx.rpcHarness.sent.length, 0);

  now += 10_000;
  const restarted = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });
  const next = await restarted.run("schedule");
  assert.ok(next);
  assert.equal(next.status, "advised");
  assert.equal(fx.rpcHarness.sent.length, 0);
});

test("per-day proposal cap enforces policy limit across restarts and resets on the next UTC day", async () => {
  const fx = setupSquadron();
  const auditDir = join(tempDir("agt02-cap-"), "audit");
  const pol = await signedPolicy(fx.multisigAddr, fx.human1, {
    monthlySpendUsd: "20000",
    agent: { mayPropose: true, maxProposalsPerDay: 1, actions: ["swap"] },
  });
  let now = NOW;

  const makeRunner = () => createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(multiBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  // Run 1 proposes for `runway` (first in rule order).
  const r1 = await makeRunner().run("schedule");
  assert.equal(r1?.status, "proposed");
  assert.equal(r1?.proposal?.index, "1");

  // Run 2 on the same UTC day (fresh instance): `singleAsset:SOL` is still unblocked, but daily cap 1/1 binds.
  now += 60_000;
  const r2 = await makeRunner().run("schedule");
  assert.equal(r2?.status, "advised");
  assert.equal(r2?.proposal, undefined);
  assert.equal(fx.onChainTransactionIndex(), 1n);

  // Advance past midnight UTC -> daily cap resets and `singleAsset:SOL` may now propose!
  now += DAY_MS;
  const r3 = await makeRunner().run("schedule");
  assert.equal(r3?.status, "proposed");
  assert.equal(r3?.proposal?.index, "2");
  assert.equal(fx.onChainTransactionIndex(), 2n);
});

test("executing proposal #1 unblocks the breach key for tranche 2", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const auditDir = join(tempDir("agt02-tranche-"), "audit");
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  let now = NOW;
  const recipient = Keypair.generate().publicKey;

  // Use a real executable SystemProgram transfer inside the swap fixture plan so LiteSVM can execute proposal #1.
  const executableSwap = async (r: SwapPlanRequest): Promise<InnerPlan> => ({
    vaultIndex: r.env.vaultIndex,
    instructions: [{
      programId: SystemProgram.programId.toBase58(),
      keys: [
        { pubkey: r.env.vault, isSigner: true, isWritable: true },
        { pubkey: recipient.toBase58(), isSigner: false, isWritable: true },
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
  });

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    coingecko: makeCoinGecko(() => now),
    swap: executableSwap,
    store: new FileAuditStore(auditDir),
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  const r1 = await runner.run("schedule");
  assert.equal(r1?.status, "proposed");
  assert.equal(r1?.proposal?.index, "1");

  // Human approves and executes proposal #1 on LiteSVM.
  requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
  requireSuccess(await execute(fx.svm, fx.squad, { transactionIndex: 1n, member: fx.human1.keypair }));
  assert.equal(fx.onChainProposalStatus(1n), "Executed");

  // Breach still persists -> tranche 2 is now allowed!
  now += 60_000;
  const r2 = await runner.run("schedule");
  assert.equal(r2?.status, "proposed");
  assert.equal(r2?.proposal?.index, "2");
  assert.equal(fx.onChainTransactionIndex(), 2n);
});

test("proposal-only guard refuses forged vote or config proposal before signer is ever called", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  let signerCalls = 0;

  const forgedVoteBuilder = {
    async createProposal(): Promise<PreparedTx[]> {
      const ix = multisig.instructions.proposalApprove({
        multisigPda: fx.squad.multisigPda,
        transactionIndex: 1n,
        member: fx.agent.keypair.publicKey,
      });
      const msg = new TransactionMessage({
        payerKey: fx.agent.keypair.publicKey,
        recentBlockhash: fx.svm.latestBlockhash(),
        instructions: [ix],
      }).compileToV0Message();
      return [{
        txB64: Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64"),
        purpose: "proposal.create",
        multisig: fx.multisigAddr,
        transactionIndex: "1",
        feePayer: fx.agent.address,
        requiredSigners: [fx.agent.address],
        squadsInstructions: ["proposal_approve"],
        preludePrograms: [],
        computeUnitLimit: 0,
        lastValidBlockHeight: 999_999_999,
      }];
    },
  };

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    builders: forgedVoteBuilder,
    store: new FileAuditStore(join(tempDir("agt02-guard-"), "audit")),
    signStep: async (step, buf) => {
      signerCalls++;
      return signerFromAgentSigner(fx.agent.signer())(step, buf);
    },
    now: () => NOW,
  });

  const record = await runner.run("runNow");
  assert.ok(record);
  assert.equal(record.status, "refused-by-guard");
  assert.equal(record.proposal, undefined);
  assert.equal(signerCalls, 0);
  assert.equal(fx.rpcHarness.sent.length, 0);
});

test("operator-named vaults support monitoring without extending proposal authority", async () => {
  const fx = setupSquadron();
  const policy = await signedPolicy(fx.multisigAddr, fx.human1);
  for (const complete of [true, false]) {
    const source = fx.source(thinBreachBalances(fx.vault0));
    if (complete) source.snapshot = async m => loadSquadron(fx.rpcHarness.rpc, m, {
      agentKeys: [fx.agent.address], vaultIndexes: [255],
    });
    let requests = 0;
    const runner = createAgentRunner({
      multisig: fx.multisigAddr, agentKey: fx.agent.address, rpc: fx.rpcHarness.rpc,
      source, readVaultIndexes: [255], policy: () => policy,
      policySignatures: p => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
      coingecko: makeCoinGecko(() => NOW),
      swap: async () => { requests++; throw new Error("Unexpected quote"); },
      signStep: async () => { requests++; throw new Error("Unexpected signing request"); },
      store: new FileAuditStore(join(tempDir("agt02-read-vaults-"), "audit")), now: () => NOW,
    });
    const record = await runner.run("runNow");
    assert.equal(record?.status, complete ? "advised" : "error");
    assert.match(record?.error ?? "", complete ? /read-only vaults \(255\)/ : /configured vault was missing/);
    if (complete) assert.ok(record!.evaluations.some(e => e.state === "breach"));
    assert.deepEqual(record?.options, []);
    assert.equal(requests, 0);
    assert.equal(fx.rpcHarness.sent.length, 0);
  }
});

test("no CoinGecko reading returns advised with zero proposals; bad policy signature is refused", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  const store = new FileAuditStore(join(tempDir("agt02-nocg-"), "audit"));

  const noCgRunner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    coingecko: undefined,
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW,
  });
  const advised = await noCgRunner.run("schedule");
  assert.equal(advised?.status, "advised");
  assert.deepEqual(advised?.options, []);
  assert.match(advised?.error ?? "", /No current CoinGecko prices/);
  assert.equal(fx.rpcHarness.sent.length, 0);

  // Policy signed by the agent key (not a human member) is refused.
  const agentSignedPolicy = await signedPolicy(fx.multisigAddr, fx.agent);
  const badPolicyRunner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => agentSignedPolicy,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW + 1_000,
  });
  const errored = await badPolicyRunner.run("runNow");
  assert.equal(errored?.status, "error");
  assert.match(errored?.error ?? "", /SIGNER_IS_AGENT/);
  assert.equal(fx.rpcHarness.sent.length, 0);
});

test("schedule, watcher triggers and concurrent run calls serialize to one proposal", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  const store = new FileAuditStore(join(tempDir("agt02-sched-"), "audit"));
  let now = NOW;

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => (now += 1_000),
  });

  // Concurrent triggers race simultaneously -> strictly serialized, only one proposal created.
  const [a, b, c] = await Promise.all([
    runner.run("schedule"),
    runner.handleWatcherEvent({ kind: "watcher.balance", multisig: fx.multisigAddr, detail: "vault0" }),
    runner.run("runNow"),
  ]);
  const statuses = [a?.status, b?.status, c?.status];
  assert.equal(statuses.filter((s) => s === "proposed").length, 1);
  assert.equal(statuses.filter((s) => s === "advised").length, 2);
  assert.equal(b?.trigger, "watcher.balance:vault0");
  assert.equal(fx.onChainTransactionIndex(), 1n);

  // Watcher event for a different squadron is ignored.
  const ignored = await runner.handleWatcherEvent({
    kind: "watcher.position",
    multisig: Keypair.generate().publicKey.toBase58(),
  });
  assert.equal(ignored, null);

  // Schedule loop starts, runs at least one tick, and closes cleanly.
  const runs: string[] = [];
  const handle = await runner.start({
    intervalMs: 100,
    onRun: (rec) => { if (rec) runs.push(rec.runId); },
  });
  await new Promise((resolve) => setTimeout(resolve, 160));
  await handle.close();
  assert.ok(runs.length >= 1);
  assert.equal(fx.onChainTransactionIndex(), 1n);
});

test("index collision won by another member retries at the next index and lands cleanly", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1);
  const store = new FileAuditStore(join(tempDir("agt02-collide-"), "audit"));
  let injected = false;
  let now = NOW;

  const recipient = Keypair.generate().publicKey;
  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => (now += 1_000),
    hooks: {
      afterAttemptPersisted() {
        if (injected) return;
        injected = true;
        // Another member wins transaction index 1 right before the agent broadcasts!
        const transferIx = new TransactionInstruction({
          programId: SystemProgram.programId,
          data: systemTransferData(10_000n),
          keys: [
            { pubkey: fx.squad.vaultPda, isSigner: true, isWritable: true },
            { pubkey: recipient, isSigner: false, isWritable: true },
          ],
        });
        createVaultTransaction(fx.svm, fx.squad, [transferIx]);
        requireSuccess(propose(fx.svm, fx.squad, 1n));
      },
    },
  });

  const record = await runner.run("schedule");
  assert.ok(record);
  assert.equal(record.status, "proposed");
  assert.equal(record.proposal?.index, "2");
  assert.equal(fx.onChainTransactionIndex(), 2n);
  assert.equal(fx.onChainProposalStatus(2n), "Active");
  assert.equal(extractCreateMemo(fx.rpcHarness.sent.at(-1)!.txB64), agentMemo(record.runId));
});

test("computeInputsHash matches the frozen agentic contract fixture", () => {
  const fixturePath = new URL("../../../contracts/fixtures/agentic/agent-run.json", import.meta.url);
  const fixture = AgentRunRecordSchema.parse(JSON.parse(readFileSync(fixturePath, "utf8")));
  assert.equal(computeInputsHash(fixture.inputs), fixture.inputsHash);
});

test("AG-1: runner refuses options outside signed policy before building anything and records refused reasons", async () => {
  const fx = setupSquadron();
  const auditDir = join(tempDir("agt02-ag1-"), "audit");
  const store = new FileAuditStore(auditDir);
  let builderCalls = 0;
  const spyBuilders = {
    async createProposal(): Promise<PreparedTx[]> {
      builderCalls++;
      throw new Error("builders.createProposal must not be called for policy-refused options");
    },
  };

  // Case 1: allowedPrograms forbids SWAP_PROGRAM.
  const onlyOtherProgram = await signedPolicy(fx.multisigAddr, fx.human1, {
    version: 1,
    allowedPrograms: [Keypair.generate().publicKey.toBase58()],
  });
  const r1 = await createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => onlyOtherProgram,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    builders: spyBuilders,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW,
  }).run("schedule");

  assert.ok(r1);
  AgentRunRecordSchema.parse(r1);
  assert.equal(r1.status, "advised");
  assert.deepEqual(r1.options, []);
  assert.equal(builderCalls, 0);
  assert.equal(fx.rpcHarness.sent.length, 0);
  assert.match(r1.error ?? "", /allowedPrograms/);
  assert.ok(r1.evaluations.some((e) => e.rule === "allowedPrograms" && e.state === "breach"));
  const events1 = store.readEvents(fx.multisigAddr);
  const stored1 = events1.find((e) => e.kind === "run" && e.record.runId === r1.runId);
  assert.ok(stored1 && stored1.kind === "run" && (stored1.refusedOptions?.length ?? 0) > 0);
  assert.match(stored1.refusedOptions![0]!.reason, /allowedPrograms/);

  // Case 2: maxExecutionDiscountBps = 10 refuses the swap whose discount exceeds 10 bps before calling swapPlanner or builders.
  const swapSpy = makeSwapPlanner();
  const tightDiscount = await signedPolicy(fx.multisigAddr, fx.human1, {
    version: 2,
    maxExecutionDiscountBps: 10,
  });
  const r2 = await createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => tightDiscount,
    coingecko: makeCoinGecko(() => NOW + 1_000),
    swap: swapSpy.planner,
    builders: spyBuilders,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW + 1_000,
  }).run("runNow");

  assert.ok(r2);
  AgentRunRecordSchema.parse(r2);
  assert.equal(r2.status, "advised");
  assert.deepEqual(r2.options, []);
  assert.equal(swapSpy.requests.length, 0);
  assert.equal(builderCalls, 0);
  assert.equal(fx.rpcHarness.sent.length, 0);
  assert.match(r2.error ?? "", /executionDiscount/);
  assert.ok(r2.evaluations.some((e) => e.rule === "executionDiscount" && e.state === "breach"));
});

test("AG-2: runner refuses a policy signed by an Initiate-only member (not this server's agent key) via two-endpoint check", async () => {
  const svm = makeSvm();
  const voter = makeWallet();
  const proposerBot = makeWallet();
  const agent = makeWallet();
  const squad = setupMultisig(svm, {
    member: voter.keypair,
    threshold: 1,
    timeLock: 60,
    members: [
      { key: voter.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: proposerBot.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      { key: agent.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(agent.keypair.publicKey, 1_000_000_000n);
  const rpcHarness = makeLocalRpc(svm);
  const multisigAddr = squad.multisigPda.toBase58();
  const vault0 = squad.vaultPda.toBase58();

  const botSigned = await signedPolicy(multisigAddr, proposerBot, {
    version: 1,
    maxPoolImpactBps: 10000,
    maxExecutionDiscountBps: 10000,
  });
  const runner = createAgentRunner({
    multisig: multisigAddr,
    agentKey: agent.address,
    rpc: rpcHarness.rpc,
    source: {
      snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agent.address] }),
      balances: async () => thinBreachBalances(vault0),
      positions: async () => [],
    },
    policy: () => botSigned,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(join(tempDir("agt02-ag2-"), "audit")),
    signStep: signerFromAgentSigner(agent.signer()),
    now: () => NOW,
  });

  const rec = await runner.run("runNow");
  assert.equal(rec?.status, "error");
  assert.match(rec?.error ?? "", /SIGNER_CANNOT_VOTE/);
  assert.equal(rpcHarness.sent.length, 0);
});

test("AG-3: rejected proposal keeps its breach blocked after its accounts are closed or omitted from chain list", () => {
  const MULTISIG = "11111111111111111111111111111112";
  const AGENT = "SysvarC1ock11111111111111111111111111111111";
  const POLICY = "a".repeat(64);
  const POLICY_V2 = "b".repeat(64);
  const events: AuditEvent[] = [
    { kind: "attempt", runId: "run-1", multisig: MULTISIG, breachKey: "runway", optionId: "swap.runway.sol", transactionIndex: "5", policyHash: POLICY, inputsHash: POLICY, at: 1 },
    {
      kind: "run",
      breachKey: "runway",
      resolution: "proposed",
      record: {
        runId: "run-1",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 1,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [{ rule: "runway", state: "breach", current: "2", limit: "6", onChain: false }],
        options: [{ id: "swap.runway.sol", summary: "s", plan: { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] }, effect: { runway: "6" } }],
        chosen: { id: "swap.runway.sol", by: "rule", reason: "r" },
        proposal: { index: "5", sig: "1".repeat(64) },
        status: "proposed",
      },
    },
  ];

  // Exact f-dedupe-closed assertions:
  const whilePresent = computeBlockedBreaches(events, {
    policyHash: POLICY,
    onChainProposals: [{ index: "5", status: "rejected", stale: false, creator: AGENT }],
  });
  assert.equal(whilePresent.get("runway")?.reason, "rejected-episode");

  const whenMissing = computeBlockedBreaches(events, { policyHash: POLICY, onChainProposals: [] });
  assert.ok(whenMissing.has("runway"), "breach runway must stay blocked when proposal is missing from on-chain list");

  // Confirmed closed via two-endpoint PDA read: still blocked under same policy, unblocked once policy changes.
  const whenClosedSamePolicy = computeBlockedBreaches(events, {
    policyHash: POLICY,
    onChainProposals: [],
    closedIndexes: ["5"],
  });
  assert.equal(whenClosedSamePolicy.get("runway")?.reason, "rejected-episode");

  const whenClosedNewPolicy = computeBlockedBreaches(events, {
    policyHash: POLICY_V2,
    onChainProposals: [],
    closedIndexes: ["5"],
  });
  assert.equal(whenClosedNewPolicy.has("runway"), false);

  // If an earlier run observed `executed` before closure, the breach unblocks even when missing from chain.
  const withObservedExecuted: AuditEvent[] = [
    ...events,
    {
      kind: "run",
      resolution: "advised",
      observedProposals: [{ index: "5", status: "executed", stale: false }],
      record: {
        runId: "run-2",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 2,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [],
        options: [],
        status: "advised",
      },
    },
  ];
  assert.equal(computeBlockedBreaches(withObservedExecuted, { policyHash: POLICY, onChainProposals: [] }).has("runway"), false);
});

test("AG-3: LiteSVM end-to-end — closing a rejected proposal's accounts via vault_transaction_accounts_close does not re-propose", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const auditDir = join(tempDir("agt02-ag3-svm-"), "audit");
  const store = new FileAuditStore(auditDir);
  let activePolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
  let now = NOW;

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => activePolicy,
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  // Run 1 proposes #1.
  const r1 = await runner.run("schedule");
  assert.equal(r1?.status, "proposed");
  assert.equal(r1?.proposal?.index, "1");
  assert.equal(fx.onChainProposalStatus(1n), "Active");

  // Human members reject #1 (threshold=1 with 2 voters -> rejectCutoff = 2 - 1 + 1 = 2; both voters reject).
  const reject1 = multisig.instructions.proposalReject({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    member: fx.human1.keypair.publicKey,
  });
  const reject2 = multisig.instructions.proposalReject({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    member: fx.human2.keypair.publicKey,
  });
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [reject1], "reject-1"));
  requireSuccess(sendV0(fx.svm, fx.human2.keypair, [fx.human2.keypair], [reject2], "reject-2"));
  assert.equal(fx.onChainProposalStatus(1n), "Rejected");

  // An outsider closes #1's accounts permissionlessly (setupMultisig set rentCollector = human1).
  const outsider = Keypair.generate();
  fx.svm.airdrop(outsider.publicKey, 1_000_000_000n);
  const closeIx = multisig.instructions.vaultTransactionAccountsClose({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    rentCollector: fx.human1.keypair.publicKey,
  });
  requireSuccess(sendV0(fx.svm, outsider, [outsider], [closeIx], "vault_transaction_accounts_close"));
  assert.equal(fx.onChainProposalStatus(1n), null, "proposal #1 account is closed on chain");

  // Run 2 under the same policy MUST NOT re-propose the rejected breach!
  now += 60_000;
  const r2 = await runner.run("runNow");
  assert.equal(r2?.status, "advised");
  assert.equal(r2?.proposal, undefined);
  assert.equal(fx.onChainTransactionIndex(), 1n);
  assert.equal(fx.rpcHarness.sent.length, 1);

  // After members sign Policy v2, the new episode is allowed to propose #2.
  now += 60_000;
  activePolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 2 });
  const r3 = await runner.run("runNow");
  assert.equal(r3?.status, "proposed");
  assert.equal(r3?.proposal?.index, "2");
  assert.equal(fx.onChainTransactionIndex(), 2n);
});

test("AG-6: two-endpoint permission check verifies spending limits and catches primary GPA omission via secondaryRpc", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const limitCreateKey = Keypair.generate().publicKey;
  const [spendingLimitPda] = multisig.getSpendingLimitPda({
    multisigPda: fx.squad.multisigPda,
    createKey: limitCreateKey,
  });

  // Create a real SpendingLimit account on LiteSVM naming the agent key.
  const addLimitIx = multisig.instructions.configTransactionCreate({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    creator: fx.human1.keypair.publicKey,
    rentPayer: fx.human1.keypair.publicKey,
    actions: [{
      __kind: "AddSpendingLimit",
      createKey: limitCreateKey,
      vaultIndex: 0,
      mint: PublicKey.default,
      amount: 1_000_000n as unknown as number,
      period: multisig.types.Period.Day,
      members: [fx.agent.keypair.publicKey],
      destinations: [],
    }],
  });
  const propIx = multisig.instructions.proposalCreate({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    creator: fx.human1.keypair.publicKey,
    rentPayer: fx.human1.keypair.publicKey,
  });
  const approveIx = multisig.instructions.proposalApprove({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    member: fx.human1.keypair.publicKey,
  });
  const execIx = multisig.instructions.configTransactionExecute({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    member: fx.human1.keypair.publicKey,
    rentPayer: fx.human1.keypair.publicKey,
    spendingLimits: [spendingLimitPda],
  });
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [addLimitIx, propIx, approveIx], "add-sl-prop"));
  advance(fx.svm);
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [execIx], "add-sl-exec"));
  advance(fx.svm);

  const limitAcc = await fx.rpcHarness.rpc.getAccount(spendingLimitPda.toBase58());
  assert.ok(limitAcc, "SpendingLimit account must exist on LiteSVM");

  // 1. Both primary GPA and readVerified see the spending limit -> verifyOnChainAgentPermissions throws AGENT_SPENDING_LIMIT.
  const verifiedAddrs: Address[][] = [];
  const rpcWithLimit: Rpc = {
    ...fx.rpcHarness.rpc,
    async getProgramAccounts(_programId, filters) {
      const sl = accountFilters("SpendingLimit")[0]!;
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in sl && first.memcmp.bytesB58 === sl.memcmp.bytesB58) {
        return [limitAcc];
      }
      return fx.rpcHarness.rpc.getProgramAccounts(_programId, filters);
    },
    async readVerified(addresses) {
      verifiedAddrs.push([...addresses]);
      return fx.rpcHarness.rpc.readVerified(addresses);
    },
  };
  await assert.rejects(
    verifyOnChainAgentPermissions(rpcWithLimit, fx.multisigAddr, fx.agent.address),
    (e: unknown) => e instanceof AgentPermissionError && e.code === "AGENT_SPENDING_LIMIT",
  );
  assert.ok(
    verifiedAddrs.some((batch) => batch.includes(spendingLimitPda.toBase58())),
    "spending limit address must be verified through readVerified",
  );

  // 2. Endpoint disagreement on the spending limit account refuses to start.
  const rpcMismatchOnLimit: Rpc = {
    ...rpcWithLimit,
    async readVerified(addresses) {
      const res = await fx.rpcHarness.rpc.readVerified(addresses);
      if (addresses.includes(spendingLimitPda.toBase58())) {
        return { ...res, read: { ...res.read, match: false } };
      }
      return res;
    },
  };
  await assert.rejects(
    verifyOnChainAgentPermissions(rpcMismatchOnLimit, fx.multisigAddr, fx.agent.address),
    /disagree/,
  );

  // 3. Primary endpoint omits the spending limit from getProgramAccounts, secondaryRpc returns it -> caught!
  const primaryOmitsLimit: Rpc = {
    ...fx.rpcHarness.rpc,
    async getProgramAccounts() {
      return [];
    },
  };
  await assert.rejects(
    verifyOnChainAgentPermissions(primaryOmitsLimit, fx.multisigAddr, fx.agent.address, { secondaryRpc: rpcWithLimit }),
    (e: unknown) => e instanceof AgentPermissionError && e.code === "AGENT_SPENDING_LIMIT",
  );
});

test("AG-2: threshold > 1 runner produces advice record and proposes nothing until threshold distinct voting human members sign", async () => {
  const svm = makeSvm();
  const voter1 = makeWallet();
  const voter2 = makeWallet();
  const proposerBot = makeWallet();
  const agent = makeWallet();
  const squad = setupMultisig(svm, {
    member: voter1.keypair,
    threshold: 2,
    timeLock: 0,
    members: [
      { key: voter1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: voter2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: proposerBot.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
      { key: agent.keypair.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(agent.keypair.publicKey, 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpcHarness = makeLocalRpc(svm);
  const multisigAddr = squad.multisigPda.toBase58();
  const vault0 = squad.vaultPda.toBase58();

  const pol = await signedPolicy(multisigAddr, voter1, {
    version: 1,
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "alert"] },
  });
  let coSigs: PolicySignature[] = [
    coSignPolicy(multisigAddr, pol, voter1), // duplicate of primary signer
    coSignPolicy(multisigAddr, pol, proposerBot), // Initiate-only, no Vote
    coSignPolicy(multisigAddr, pol, agent), // agent key never counts
  ];
  let now = NOW;
  let signCalls = 0;
  const alerts: AgentRunnerNotification[] = [];

  const runner = createAgentRunner({
    multisig: multisigAddr,
    agentKey: agent.address,
    rpc: rpcHarness.rpc,
    source: {
      snapshot: (m) => loadSquadron(rpcHarness.rpc, m, { agentKeys: [agent.address] }),
      balances: async () => thinBreachBalances(vault0),
      positions: async () => [],
    },
    policy: () => pol,
    policySignatures: () => coSigs,
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store: new FileAuditStore(join(tempDir("agt02-ag2-thresh-"), "audit")),
    signStep: async (step, buf) => {
      signCalls++;
      return signerFromAgentSigner(agent.signer())(step, buf);
    },
    onNotify: (n) => { alerts.push(n); },
    now: () => now,
  });

  // Only 1 valid voting human signature on a 2-of-2 squadron: advises only, explains why, proposes nothing, and emits no policy.breach alert.
  const r1 = await runner.run("schedule");
  assert.ok(r1);
  AgentRunRecordSchema.parse(r1);
  assert.equal(r1.status, "advised");
  assert.equal(r1.proposal, undefined);
  assert.ok(r1.options.length > 0, "advice record still surfaces sized options");
  assert.match(r1.error ?? "", /waiting for 1 more signature/i);
  assert.equal(signCalls, 0);
  assert.equal(rpcHarness.sent.length, 0);
  assert.equal(alerts.filter((a) => a.type === "policy.breach").length, 0, "unapproved policy must not emit policy.breach alerts");

  // Adding a second distinct voting human member's signature over the same policy hash satisfies threshold 2.
  coSigs = [...coSigs, coSignPolicy(multisigAddr, pol, voter2)];
  now += 10_000;
  const r2 = await runner.run("runNow");
  assert.ok(r2);
  assert.equal(r2.status, "proposed");
  assert.equal(r2.proposal?.index, "1");
  assert.equal(rpcHarness.sent.length, 1);
});

test("AG-9: stale does not unblock an approved vault proposal, a rejected proposal, or a closed stale-index proposal", () => {
  const MULTISIG = "11111111111111111111111111111112";
  const AGENT = "SysvarC1ock11111111111111111111111111111111";
  const POLICY = "a".repeat(64);
  const POLICY_V2 = "b".repeat(64);
  const breachEval = { rule: "runway", state: "breach" as const, current: "2", limit: "6", onChain: false };
  const option = { id: "swap.runway.sol", summary: "s", plan: { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] }, effect: { runway: "6" } };
  const events: AuditEvent[] = [
    { kind: "attempt", runId: "run-1", multisig: MULTISIG, breachKey: "runway", optionId: option.id, transactionIndex: "5", policyHash: POLICY, inputsHash: POLICY, at: 1 },
    {
      kind: "run",
      breachKey: "runway",
      resolution: "proposed",
      record: {
        runId: "run-1",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 1,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        chosen: { id: option.id, by: "rule", reason: "r" },
        proposal: { index: "5", sig: "1".repeat(64) },
        status: "proposed",
      },
    },
  ];

  // Exact ag9-stale-unblocks case 1: approved + stale vault proposal stays executable -> open-proposal block.
  const approvedStale = computeBlockedBreaches(events, {
    policyHash: POLICY,
    staleTransactionIndex: "6",
    onChainProposals: [{ index: "5", status: "approved", stale: true, creator: AGENT }],
  });
  assert.equal(approvedStale.get("runway")?.reason, "open-proposal");

  // Exact ag9-stale-unblocks case 2: rejected + stale proposal keeps its episode blocked.
  const rejectedStale = computeBlockedBreaches(events, {
    policyHash: POLICY,
    staleTransactionIndex: "6",
    onChainProposals: [{ index: "5", status: "rejected", stale: true, creator: AGENT }],
  });
  assert.equal(rejectedStale.get("runway")?.reason, "rejected-episode");

  // Exact ag9-stale-unblocks case 3: missing/closed proposal below staleTransactionIndex stays blocked.
  const missingStale = computeBlockedBreaches(events, {
    policyHash: POLICY,
    staleTransactionIndex: "6",
    onChainProposals: [],
  });
  assert.ok(missingStale.has("runway"), "closed rejected proposal at a stale index must stay blocked");

  // Active/draft stale proposals ARE dead on chain and unblock.
  const activeStale = computeBlockedBreaches(events, {
    policyHash: POLICY,
    staleTransactionIndex: "6",
    onChainProposals: [{ index: "5", status: "active", stale: true, creator: AGENT }],
  });
  assert.equal(activeStale.has("runway"), false);

  // Multiple proposals for the same breach key: even if a newer proposal (#8) executed, an earlier
  // still-executable approved+stale proposal (#5) keeps the breach blocked regardless of policy change.
  const multiEvents: AuditEvent[] = [
    ...events,
    { kind: "attempt", runId: "run-2", multisig: MULTISIG, breachKey: "runway", optionId: option.id, transactionIndex: "8", policyHash: POLICY_V2, inputsHash: POLICY_V2, at: 2 },
    {
      kind: "run",
      breachKey: "runway",
      resolution: "proposed",
      record: {
        runId: "run-2",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 2,
        policyHash: POLICY_V2,
        inputsHash: POLICY_V2,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        chosen: { id: option.id, by: "rule", reason: "r" },
        proposal: { index: "8", sig: "2".repeat(64) },
        status: "proposed",
      },
    },
  ];
  const stillExecutableEarlier = computeBlockedBreaches(multiEvents, {
    policyHash: POLICY_V2,
    staleTransactionIndex: "6",
    onChainProposals: [
      { index: "5", status: "approved", stale: true, creator: AGENT },
      { index: "8", status: "executed", stale: false, creator: AGENT },
    ],
  });
  assert.equal(stillExecutableEarlier.get("runway")?.reason, "open-proposal");
  assert.equal(stillExecutableEarlier.get("runway")?.index, "5");
});

test("AG-9: LiteSVM end-to-end — config change making an approved or closed rejected proposal stale keeps the breach blocked", async () => {
  // Part A: approved vault proposal #1 becomes stale after config tx #2 (setTimeLock) -> still executable -> blocked!
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 60 });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store: new FileAuditStore(join(tempDir("agt02-ag9-appr-"), "audit")),
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Approve #1 (still time-locked, executable).
    requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
    assert.equal(fx.onChainProposalStatus(1n), "Approved");

    // Execute a config transaction (#2) that raises staleTransactionIndex to 2.
    const cfgCreate = multisig.instructions.configTransactionCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
      actions: [{ __kind: "SetTimeLock", newTimeLock: 120 }],
    });
    const cfgProp = multisig.instructions.proposalCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    const cfgApprove = multisig.instructions.proposalApprove({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
    });
    const cfgExec = multisig.instructions.configTransactionExecute({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cfgCreate, cfgProp, cfgApprove], "cfg-2-prop"));
    advance(fx.svm, { secs: 120n });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cfgExec], "cfg-2-exec"));
    advance(fx.svm);

    // Run 2 MUST NOT propose a second sale while #1 is approved+stale (still executable).
    now += 60_000;
    const r2 = await runner.run("runNow");
    assert.equal(r2?.status, "advised");
    assert.equal(r2?.proposal, undefined);
    assert.equal(fx.rpcHarness.sent.length, 1);
  }

  // Part B: rejected #1 + config change #2 (staleTransactionIndex = 2) + closed #1 accounts -> stays blocked!
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store: new FileAuditStore(join(tempDir("agt02-ag9-rej-"), "audit")),
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Both voters reject #1 (threshold=1 with 2 voters -> rejectCutoff = 2).
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [
      multisig.instructions.proposalReject({ multisigPda: fx.squad.multisigPda, transactionIndex: 1n, member: fx.human1.keypair.publicKey }),
    ], "rej-1"));
    requireSuccess(sendV0(fx.svm, fx.human2.keypair, [fx.human2.keypair], [
      multisig.instructions.proposalReject({ multisigPda: fx.squad.multisigPda, transactionIndex: 1n, member: fx.human2.keypair.publicKey }),
    ], "rej-2"));
    assert.equal(fx.onChainProposalStatus(1n), "Rejected");

    // Execute config change #2 (staleTransactionIndex = 2) and close #1's accounts.
    const cfgCreate = multisig.instructions.configTransactionCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
      actions: [{ __kind: "SetTimeLock", newTimeLock: 30 }],
    });
    const cfgProp = multisig.instructions.proposalCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    const cfgApprove = multisig.instructions.proposalApprove({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
    });
    const cfgExec = multisig.instructions.configTransactionExecute({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cfgCreate, cfgProp, cfgApprove, cfgExec], "cfg-2"));
    advance(fx.svm);

    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "close-1"));
    assert.equal(fx.onChainProposalStatus(1n), null);

    // Run 2 MUST NOT re-propose under the same policy even though #1 is closed and <= staleTransactionIndex!
    now += 60_000;
    const r2 = await runner.run("runNow");
    assert.equal(r2?.status, "advised");
    assert.equal(r2?.proposal, undefined);
    assert.equal(fx.rpcHarness.sent.length, 1);
  }
});

test("AG-11 & AG-13: classifyClosedProposal and computeBlockedBreaches use verified execute signature or fall back strictly to stored state, never unblocking approved+closed without proof", () => {
  const MULTISIG = "11111111111111111111111111111112";
  const POLICY = "a".repeat(64);
  const EXEC_SIG = "5".repeat(88);
  const breachEval = { rule: "runway", state: "breach" as const, current: "2", limit: "6", onChain: false };
  const option = { id: "swap.runway.sol", summary: "tranche 1 of 3", plan: { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] }, effect: { runway: "3" } };
  const baseEvents: AuditEvent[] = [
    { kind: "attempt", runId: "run-1", multisig: MULTISIG, breachKey: "runway", optionId: option.id, transactionIndex: "5", policyHash: POLICY, inputsHash: POLICY, at: 1 },
    {
      kind: "run",
      breachKey: "runway",
      resolution: "proposed",
      record: {
        runId: "run-1",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 1,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        chosen: { id: option.id, by: "rule", reason: "r" },
        proposal: { index: "5", sig: "1".repeat(64) },
        status: "proposed",
      },
    },
  ];

  // Direct unit checks of classifyClosedProposal (AG-11 + AG-13):
  assert.equal(classifyClosedProposal({}), "rejected");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "approved", stale: false } }), "rejected");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "active", stale: false } }), "rejected");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "active", stale: true } }), "stale");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "executed", stale: false } }), "executed");
  assert.equal(classifyClosedProposal({ executeSig: EXEC_SIG }), "executed");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "approved", stale: false }, executeSig: EXEC_SIG }), "executed");
  // Terminal rejected/cancelled can NEVER be overridden even if a signature is passed:
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "rejected", stale: false }, executeSig: EXEC_SIG }), "rejected");
  assert.equal(classifyClosedProposal({ observed: { index: "5", status: "cancelled", stale: false }, executeSig: EXEC_SIG }), "rejected");

  // Absence of the account alone stays blocked as rejected-episode.
  const absenceOnly = computeBlockedBreaches(baseEvents, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
  });
  assert.equal(absenceOnly.get("runway")?.reason, "rejected-episode");

  // AG-13: Last observed `approved` + confirmed closed WITHOUT execute signature MUST stay blocked
  // (Squads v4 allows Approved -> proposal_cancel -> Cancelled -> vault_transaction_accounts_close).
  const eventsWithApproved: AuditEvent[] = [
    ...baseEvents,
    {
      kind: "run",
      breachKey: "runway",
      resolution: "advised",
      observedProposals: [{ index: "5", status: "approved", stale: false }],
      record: {
        runId: "run-2",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 2,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        status: "advised",
      },
    },
  ];
  const afterApprovedCloseNoExecSig = computeBlockedBreaches(eventsWithApproved, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
  });
  assert.equal(afterApprovedCloseNoExecSig.get("runway")?.reason, "rejected-episode");

  // AG-11: With a verified execute signature provided, closed proposal (even last observed approved or unobserved) unblocks!
  const afterApprovedCloseWithExecSig = computeBlockedBreaches(eventsWithApproved, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
    executeSignatures: { "5": EXEC_SIG },
  });
  assert.equal(afterApprovedCloseWithExecSig.has("runway"), false);

  // AG-11 fallback: without executeSignature, a stored `executed` observation unblocks after close.
  const eventsWithExecuted: AuditEvent[] = [
    ...baseEvents,
    {
      kind: "run",
      breachKey: "runway",
      resolution: "advised",
      observedProposals: [{ index: "5", status: "executed", stale: false }],
      record: {
        runId: "run-2",
        multisig: MULTISIG,
        trigger: "schedule",
        at: 2,
        policyHash: POLICY,
        inputsHash: POLICY,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        status: "advised",
      },
    },
  ];
  const afterObservedExecutedClose = computeBlockedBreaches(eventsWithExecuted, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
  });
  assert.equal(afterObservedExecutedClose.has("runway"), false);

  // If NOT confirmed closed (e.g. GPA omission), last observed approved MUST stay blocked as open-proposal!
  const omittedWhileApproved = computeBlockedBreaches(eventsWithApproved, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
  });
  assert.equal(omittedWhileApproved.get("runway")?.reason, "open-proposal");

  // With confirmed execute transaction signature status (`executedIndexes`), even without prior observation, unblocks!
  const withConfirmedExecuteSig = computeBlockedBreaches(baseEvents, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
    executedIndexes: new Set(["5"]),
  });
  assert.equal(withConfirmedExecuteSig.has("runway"), false);
});

test("AG-11: LiteSVM end-to-end — tranche 1 executed and closed unblocks tranche 2 via stored executed observation or two-endpoint confirmed execute signature", async () => {
  const executableSwap = (recipient: PublicKey) => async (r: SwapPlanRequest): Promise<InnerPlan> => ({
    vaultIndex: r.env.vaultIndex,
    instructions: [{
      programId: SystemProgram.programId.toBase58(),
      keys: [
        { pubkey: r.env.vault, isSigner: true, isWritable: true },
        { pubkey: recipient.toBase58(), isSigner: false, isWritable: true },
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
  });

  // Subcase A (fallback without executeSignature): Run 2 observes Executed on chain before closure -> Run 3 unblocks tranche 2.
  {
    const fxA = setupSquadron({ threshold: 1, timeLock: 0 });
    const storeA = new FileAuditStore(join(tempDir("agt02-ag11-obs-a-"), "audit"));
    const polA = await signedPolicy(fxA.multisigAddr, fxA.human1, {
      version: 1,
      agent: { mayPropose: true, maxProposalsPerDay: 1, actions: ["swap"] },
    });
    let nowA = NOW;
    const runnerA = createAgentRunner({
      multisig: fxA.multisigAddr,
      agentKey: fxA.agent.address,
      rpc: fxA.rpcHarness.rpc,
      source: fxA.source(thinBreachBalances(fxA.vault0)),
      policy: () => polA,
      coingecko: makeCoinGecko(() => nowA),
      swap: executableSwap(Keypair.generate().publicKey),
      store: storeA,
      signStep: signerFromAgentSigner(fxA.agent.signer()),
      now: () => nowA,
    });
    const a1 = await runnerA.run("schedule");
    assert.equal(a1?.status, "proposed");
    assert.equal(a1?.proposal?.index, "1");
    requireSuccess(approve(fxA.svm, fxA.squad, 1n, fxA.human1.keypair));
    requireSuccess(await execute(fxA.svm, fxA.squad, { transactionIndex: 1n, member: fxA.human1.keypair }));
    // Same day (cap 1 reached): Run 2 advises and records `executed` in observedProposals.
    nowA += 10_000;
    const a2 = await runnerA.run("schedule");
    assert.equal(a2?.status, "advised");
    const run2Ev = storeA.readEvents(fxA.multisigAddr).find((e) => e.kind === "run" && e.record.runId === a2?.runId);
    assert.ok(run2Ev && run2Ev.kind === "run" && run2Ev.observedProposals?.some((o) => o.index === "1" && o.status === "executed"));
    // Close #1's accounts before next UTC day; Run 3 (next UTC day, no executeSignature) unblocks via stored `executed`!
    requireSuccess(sendV0(fxA.svm, fxA.human1.keypair, [fxA.human1.keypair], [
      multisig.instructions.vaultTransactionAccountsClose({
        multisigPda: fxA.squad.multisigPda,
        transactionIndex: 1n,
        rentCollector: fxA.human1.keypair.publicKey,
      }),
    ], "close-exec-a1"));
    assert.equal(fxA.onChainProposalStatus(1n), null);
    nowA += DAY_MS;
    const a3 = await runnerA.run("schedule");
    assert.equal(a3?.status, "proposed");
    assert.equal(a3?.proposal?.index, "2");
  }

  // Subcase B (caller provides executeSignature): Approve + execute + close ALL happen between Run 1 and Run 2.
  // Verifies across both endpoints (matching slot), rejects failed/mismatched-slot sigs, and persists `executed`.
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const store = new FileAuditStore(join(tempDir("agt02-ag11-sig-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    let knownExecSig: Sig | null = null;
    const secondaryStatuses = new Map<Sig, SignatureStatus>();
    const secondaryRpc: Rpc = {
      ...fx.rpcHarness.rpc,
      endpoint: "http://local-rpc-2.test",
      async getSignatureStatuses(sigs) {
        return sigs.map((s) => secondaryStatuses.get(s) ?? null);
      },
    };

    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      secondaryRpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: executableSwap(Keypair.generate().publicKey),
      executeSignature: (idx) => (idx === "1" ? knownExecSig : null),
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Approve, execute, and immediately close #1 before any run sees `approved` or `executed`.
    requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
    requireSuccess(await execute(fx.svm, fx.squad, { transactionIndex: 1n, member: fx.human1.keypair }));
    const execSig = "5".repeat(88);
    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "close-fast-1"));
    assert.equal(fx.onChainProposalStatus(1n), null);

    // Failed execute signature -> does NOT unblock from account absence alone.
    knownExecSig = execSig;
    fx.rpcHarness.statuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: "InstructionError" });
    secondaryStatuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: "InstructionError" });
    now += 30_000;
    const rFailedSig = await runner.run("schedule");
    assert.equal(rFailedSig?.status, "advised");
    assert.equal(fx.onChainTransactionIndex(), 1n);

    // Slot disagreement across the two endpoints -> does NOT unblock!
    fx.rpcHarness.statuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: null });
    secondaryStatuses.set(execSig, { signature: execSig, slot: 11, confirmationStatus: "confirmed", err: null });
    now += 30_000;
    const rSlotMismatch = await runner.run("schedule");
    assert.equal(rSlotMismatch?.status, "advised");
    assert.equal(fx.onChainTransactionIndex(), 1n);

    // Once BOTH endpoints confirm err === null & matching slot -> unblocks and proposes tranche 2!
    secondaryStatuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: null });
    now += 30_000;
    const rConfirmed = await runner.run("schedule");
    assert.equal(rConfirmed?.status, "proposed");
    assert.equal(rConfirmed?.proposal?.index, "2");
    const confirmedEvent = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === rConfirmed?.runId);
    assert.ok(confirmedEvent && confirmedEvent.kind === "run" && confirmedEvent.observedProposals?.some((o) => o.index === "1" && o.status === "executed" && o.executeSig === execSig));
  }
});

test("AG-13: LiteSVM end-to-end — cancelling an Approved proposal and closing its accounts does not re-propose the cancelled breach", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 60 });
  const store = new FileAuditStore(join(tempDir("agt02-ag13-"), "audit"));
  let activePolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
  let now = NOW;

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => activePolicy,
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  // 1. Run 1 proposes #1 for breach `runway`.
  const r1 = await runner.run("schedule");
  assert.equal(r1?.status, "proposed");
  assert.equal(r1?.proposal?.index, "1");

  // 2. Human approves #1 (time lock = 60s); Run 2 observes `approved` and persists it in observedProposals.
  requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
  assert.equal(fx.onChainProposalStatus(1n), "Approved");
  now += 10_000;
  const r2 = await runner.run("schedule");
  assert.equal(r2?.status, "advised");
  const ev2 = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === r2?.runId);
  assert.ok(ev2 && ev2.kind === "run" && ev2.observedProposals?.some((o) => o.index === "1" && o.status === "approved"));

  // 3. Before execution, human atomically CANCELS #1 and CLOSES its accounts in one transaction
  //    (so `Cancelled` is never observed on chain between runs).
  const cancelIx = multisig.instructions.proposalCancel({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    member: fx.human1.keypair.publicKey,
  });
  const closeIx = multisig.instructions.vaultTransactionAccountsClose({
    multisigPda: fx.squad.multisigPda,
    transactionIndex: 1n,
    rentCollector: fx.human1.keypair.publicKey,
  });
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cancelIx, closeIx], "cancel-and-close-1"));
  assert.equal(fx.onChainProposalStatus(1n), null, "proposal #1 is Cancelled and Closed on chain");

  // 4. Run 3 under the SAME Policy v1 MUST NOT re-propose the cancelled breach, and records closedProposals: ["1"].
  now += 60_000;
  const r3 = await runner.run("schedule");
  assert.equal(r3?.status, "advised", `agent re-proposed index ${r3?.proposal?.index} after members cancelled #1`);
  assert.equal(fx.rpcHarness.sent.length, 1);
  assert.deepEqual(trackedProposalIndexes(store.readEvents(fx.multisigAddr)), [], "closed proposal #1 is retired from PDA polling");

  // 5. Run 4 under the SAME Policy v1 STILL blocks the cancelled breach even after #1 is retired from trackedProposalIndexes.
  now += 60_000;
  const r4 = await runner.run("schedule");
  assert.equal(r4?.status, "advised");
  assert.equal(fx.rpcHarness.sent.length, 1);

  // 6. Only after members sign Policy v2 (new episode) is a new proposal allowed.
  now += 60_000;
  activePolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 2 });
  const r5 = await runner.run("schedule");
  assert.equal(r5?.status, "proposed");
  assert.equal(r5?.proposal?.index, "2");
});

test("AG-14: send-uncertain/attempt entries do not permanently brick a breach after rejection, close, pass+Policy v2, or lost collision", () => {
  const MULTISIG = "11111111111111111111111111111112";
  const AGENT = "SysvarC1ock11111111111111111111111111111111";
  const OTHER = "Vote111111111111111111111111111111111111111";
  const POLICY_V1 = "a".repeat(64);
  const POLICY_V2 = "b".repeat(64);
  const breachEval = { rule: "runway", state: "breach" as const, current: "2", limit: "6", onChain: false };
  const passEval = { rule: "runway", state: "pass" as const, current: "10", limit: "6", onChain: false };
  const option = {
    id: "swap.runway.sol",
    summary: "s",
    plan: { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] },
    effect: { runway: "6" },
  };
  const sendUncertainThenPassEvents: AuditEvent[] = [
    { kind: "attempt", runId: "run-1", multisig: MULTISIG, breachKey: "runway", optionId: option.id, transactionIndex: "5", policyHash: POLICY_V1, inputsHash: POLICY_V1, at: 1 },
    {
      kind: "run",
      breachKey: "runway",
      resolution: "send-uncertain",
      record: {
        runId: "run-1", multisig: MULTISIG, trigger: "schedule", at: 1, policyHash: POLICY_V1, inputsHash: POLICY_V1,
        inputs: [], evaluations: [breachEval], options: [option], chosen: { id: option.id, by: "rule", reason: "r" },
        status: "error", error: "Timed out confirming transaction",
      },
    },
    {
      kind: "run",
      resolution: "advised",
      observedProposals: [{ index: "5", status: "rejected", stale: false }],
      record: {
        runId: "run-2", multisig: MULTISIG, trigger: "schedule", at: 2, policyHash: POLICY_V2, inputsHash: POLICY_V2,
        inputs: [], evaluations: [passEval], options: [], status: "advised",
      },
    },
  ];

  // Exact ag14-attempt-bricks-breach assertions:
  const blockedOnChain = computeBlockedBreaches(sendUncertainThenPassEvents, {
    policyHash: POLICY_V2,
    staleTransactionIndex: "0",
    onChainProposals: [{ index: "5", status: "rejected", stale: false, creator: AGENT }],
    agentKey: AGENT,
  });
  assert.equal(blockedOnChain.has("runway"), false);

  const blockedAfterClose = computeBlockedBreaches(sendUncertainThenPassEvents, {
    policyHash: POLICY_V2,
    staleTransactionIndex: "6",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
    agentKey: AGENT,
  });
  assert.equal(blockedAfterClose.has("runway"), false);

  // Under Policy v1 BEFORE the rule passed, a rejected send-uncertain proposal still blocks as rejected-episode:
  const blockedSameEpisode = computeBlockedBreaches(sendUncertainThenPassEvents.slice(0, 2), {
    policyHash: POLICY_V1,
    staleTransactionIndex: "0",
    onChainProposals: [{ index: "5", status: "rejected", stale: false, creator: AGENT }],
    agentKey: AGENT,
  });
  assert.equal(blockedSameEpisode.get("runway")?.reason, "rejected-episode");

  // Lost index collision (another member created index 5) immediately unblocks the attempt:
  const lostCollision = computeBlockedBreaches(sendUncertainThenPassEvents.slice(0, 2), {
    policyHash: POLICY_V1,
    staleTransactionIndex: "0",
    onChainProposals: [{ index: "5", status: "active", stale: false, creator: OTHER }],
    agentKey: AGENT,
  });
  assert.equal(lostCollision.has("runway"), false);

  // Pure unit checks for checkBlockHeightExpiry slot plausibility invariants:
  // Plausible expiry:
  assert.equal(
    checkBlockHeightExpiry({
      primary: { blockHeight: 1160, slot: 1210 },
      secondary: { blockHeight: 1158, slot: 1208 },
      verifiedSlot: 1205,
      lastValidBlockHeight: 1150,
      attemptSlot: 1000,
    }).state,
    "expired",
  );
  // Implausible: blockHeight > slot:
  assert.equal(
    checkBlockHeightExpiry({
      primary: { blockHeight: 1300, slot: 1200 },
      secondary: { blockHeight: 1300, slot: 1200 },
      verifiedSlot: 1200,
      lastValidBlockHeight: 1150,
      attemptSlot: 1000,
    }).state,
    "implausible",
  );
  // Implausible: claims expiry before 151 slots elapsed since attemptSlot (spoofed low lastValidBlockHeight):
  assert.equal(
    checkBlockHeightExpiry({
      primary: { blockHeight: 1050, slot: 1060 },
      secondary: { blockHeight: 1050, slot: 1060 },
      verifiedSlot: 1060,
      lastValidBlockHeight: 100,
      attemptSlot: 1000,
    }).state,
    "implausible",
  );
  // Implausible: two endpoints disagree by > 150 slots:
  assert.equal(
    checkBlockHeightExpiry({
      primary: { blockHeight: 1160, slot: 1210 },
      secondary: { blockHeight: 1160, slot: 1400 },
      verifiedSlot: 1210,
      lastValidBlockHeight: 1150,
      attemptSlot: 1000,
    }).state,
    "implausible",
  );
});

test("AG-14: LiteSVM end-to-end — two-endpoint signature resolution (landed adopts, plausible expiry releases, unknown/implausible stays blocked & logged, bounded age releases & flags)", async () => {
  // Subcase A: send-uncertain where create tx ACTUALLY landed -> two-endpoint status adopts it.
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const store = new FileAuditStore(join(tempDir("agt02-ag14-adopt-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    let hideFirstConfirm = true;
    const primaryRpc: Rpc = {
      ...fx.rpcHarness.rpc,
      async getSignatureStatuses(sigs) {
        if (hideFirstConfirm) return sigs.map(() => null);
        return fx.rpcHarness.rpc.getSignatureStatuses(sigs);
      },
    };
    const secondaryRpc: Rpc = {
      ...fx.rpcHarness.rpc,
      endpoint: "http://local-rpc-2.test",
    };

    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: primaryRpc,
      secondaryRpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
      confirmTimeoutMs: 5,
      confirmPollMs: 1,
    });

    // Run 1 sends the tx (lands on LiteSVM!) but times out confirming -> send-uncertain with recorded createSig.
    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "error");
    assert.equal(fx.onChainProposalStatus(1n), "Active");
    const ev1 = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === r1?.runId);
    assert.ok(ev1 && ev1.kind === "run" && ev1.resolution === "send-uncertain" && ev1.createSig);

    // Run 2: proposal is adopted (confirmed on both endpoints & on chain); breach stays open-proposal blocked (no duplicate!).
    hideFirstConfirm = false;
    now += 30_000;
    const r2 = await runner.run("schedule");
    assert.equal(r2?.status, "advised");
    assert.equal(fx.rpcHarness.sent.length, 1);
    const ev2 = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === r2?.runId);
    assert.ok(ev2 && ev2.kind === "run" && ev2.attemptResolutions?.some((a) => a.runId === r1?.runId && a.outcome === "adopted"));
  }

  // Subcase B: send-uncertain where create tx was dropped (never landed):
  // - Implausible block height (bh > slot or insufficient slot advance) keeps blocked and logs in run record.
  // - Plausible expiry past lastValidBlockHeight + 5 with slot advance >= 151 on both endpoints releases and proposes!
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const store = new FileAuditStore(join(tempDir("agt02-ag14-expire-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    let dropFirstSend = true;
    let curSlot = 1000;
    let curBh = 950;
    let primaryBhOverride: BlockHeightReading | null = null;
    let secondaryBhOverride: BlockHeightReading | null = null;

    const readAccountAtCurSlot = async (addr: Address) => {
      const a = await fx.rpcHarness.rpc.getAccount(addr);
      return a ? { ...a, slot: curSlot } : null;
    };
    const makeEndpointRpc = (endpoint: string, getBhOverride: () => BlockHeightReading | null): Rpc => ({
      ...fx.rpcHarness.rpc,
      endpoint,
      async getAccount(a) { return readAccountAtCurSlot(a); },
      async getAccounts(as) { return Promise.all(as.map(readAccountAtCurSlot)); },
      async readVerified(addresses) {
        const accounts = await Promise.all(addresses.map(readAccountAtCurSlot));
        const receipts = accounts.flatMap((a) =>
          a
            ? [{
                address: a.address,
                slot: a.slot,
                dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex"),
              }]
            : [],
        );
        return { accounts, read: { match: true, endpoints: ["http://local-rpc-1.test", "http://local-rpc-2.test"], accounts: receipts } };
      },
      async getLatestBlockhash() {
        const ov = getBhOverride();
        const bh = ov?.blockHeight ?? curBh;
        const slot = ov?.slot ?? curSlot;
        return { blockhash: fx.svm.latestBlockhash(), lastValidBlockHeight: bh + 150, slot };
      },
      async send(txB64) {
        if (dropFirstSend) {
          dropFirstSend = false;
          throw new Error("Transient RPC timeout after broadcast");
        }
        return fx.rpcHarness.rpc.send(txB64);
      },
    });

    const primaryRpc = makeEndpointRpc("http://local-rpc-1.test", () => primaryBhOverride);
    const secondaryRpc = makeEndpointRpc("http://local-rpc-2.test", () => secondaryBhOverride);

    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: primaryRpc,
      secondaryRpc,
      source: {
        snapshot: (m) => loadSquadron(primaryRpc, m, { agentKeys: [fx.agent.address] }),
        balances: async () => thinBreachBalances(fx.vault0),
        positions: async () => [],
      },
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    // Run 1: send throws (dropped, never landed), recording createSig + lastValidBlockHeight (1100) + attemptSlot (1000).
    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "error");
    assert.equal(fx.rpcHarness.sent.length, 0);

    // Run 2: Implausible block height (bh = 1200 > slot = 1050) -> MUST stay blocked and say so in record.error!
    now += 20_000;
    curSlot = 1050;
    primaryBhOverride = { blockHeight: 1200, slot: 1050 };
    secondaryBhOverride = { blockHeight: 1200, slot: 1050 };
    const rImplausible = await runner.run("schedule");
    assert.equal(rImplausible?.status, "advised");
    assert.match(rImplausible?.error ?? "", /plausibility/i);
    assert.match(rImplausible?.error ?? "", /keeping breach blocked/i);
    assert.equal(fx.rpcHarness.sent.length, 0);

    // Run 3: Not yet expired (bh = 1100 <= lastValidBlockHeight + 5, slot = 1160) -> keeps blocked and says so!
    now += 20_000;
    primaryBhOverride = null;
    secondaryBhOverride = null;
    curSlot = 1160;
    curBh = 1100;
    const rNotExpired = await runner.run("schedule");
    assert.equal(rNotExpired?.status, "advised");
    assert.match(rNotExpired?.error ?? "", /keeping breach blocked/i);
    assert.equal(fx.rpcHarness.sent.length, 0);

    // Run 4: Plausibly expired on BOTH endpoints (curSlot = 1200 >= 1000 + 151, curBh = 1110 > 1100 + 5, bh <= slot) -> RELEASES and proposes!
    now += 30_000;
    curSlot = 1200;
    curBh = 1110;
    const rReleased = await runner.run("schedule");
    assert.equal(rReleased?.status, "proposed");
    assert.equal(rReleased?.proposal?.index, "1");
    assert.equal(fx.rpcHarness.sent.length, 1);
    const evRel = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === rReleased?.runId);
    assert.ok(evRel && evRel.kind === "run" && evRel.attemptResolutions?.some((a) => a.runId === r1?.runId && a.outcome === "released-expired"));
  }

  // Subcase C: Bounded age — unknown status (no secondaryRpc) stays blocked before DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS
  // and releases + flags once age >= DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS.
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const store = new FileAuditStore(join(tempDir("agt02-ag14-age-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;

    const crashed = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
      hooks: {
        afterAttemptPersisted() {
          throw new Error("Simulated crash mid-attempt");
        },
      },
    });
    await assert.rejects(crashed.run("schedule"), /Simulated crash/);

    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    // At 14 minutes (< 15 min default): still blocked and explains unknown status in record.error.
    now = NOW + DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS - 60_000;
    const rBefore = await runner.run("schedule");
    assert.equal(rBefore?.status, "advised");
    assert.match(rBefore?.error ?? "", /Unresolved attempt/i);
    assert.match(rBefore?.error ?? "", /keeping breach blocked/i);
    assert.equal(fx.rpcHarness.sent.length, 0);

    // At 15 minutes (>= DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS): released, flagged in attemptResolutions and record.error, and proposes!
    now = NOW + DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS;
    const rAfter = await runner.run("schedule");
    assert.equal(rAfter?.status, "proposed");
    assert.equal(rAfter?.proposal?.index, "1");
    assert.match(rAfter?.error ?? "", /Flagged:.*aged-out/i);
    const evFlagged = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === rAfter?.runId);
    assert.ok(
      evFlagged
      && evFlagged.kind === "run"
      && evFlagged.attemptResolutions?.some((a) => a.outcome === "released-aged-out" && a.flagged === true),
    );
  }
});

test("AG-15: trackedProposalIndexes retires closed and terminal historical proposals, and readVerified is chunked to <= 100 accounts", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const store = new FileAuditStore(join(tempDir("agt02-ag15-"), "audit"));
  const oldPolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
  const newPolicy = await signedPolicy(fx.multisigAddr, fx.human1, { version: 2 });
  const breachEval = { rule: "runway", state: "breach" as const, current: "2", limit: "6", onChain: false };
  const option = {
    id: "swap.runway.sol",
    summary: "s",
    plan: { vaultIndex: 0, instructions: [], lookupTables: [], ephemeralSigners: 0, actions: [] },
    effect: { runway: "6" },
  };

  // Seed 105 historical proposals under oldPolicy (observed `approved` previously, not yet confirmed closed in store).
  const historicalBase = NOW - 2 * DAY_MS;
  for (let i = 1; i <= 105; i++) {
    const idx = String(i);
    const runId = `hist-${i}`;
    store.appendAttempt({
      kind: "attempt",
      runId,
      multisig: fx.multisigAddr,
      breachKey: "runway",
      optionId: option.id,
      transactionIndex: idx,
      policyHash: oldPolicy.hash,
      inputsHash: oldPolicy.hash,
      at: historicalBase + i,
    });
    store.appendRun({
      kind: "run",
      breachKey: "runway",
      resolution: "proposed",
      record: {
        runId,
        multisig: fx.multisigAddr,
        trigger: "schedule",
        at: historicalBase + i,
        policyHash: oldPolicy.hash,
        inputsHash: oldPolicy.hash,
        inputs: [],
        evaluations: [breachEval],
        options: [option],
        chosen: { id: option.id, by: "rule", reason: "r" },
        proposal: { index: idx, sig: "1".repeat(64) },
        status: "proposed",
      },
    });
  }
  store.appendRun({
    kind: "run",
    resolution: "advised",
    observedProposals: Array.from({ length: 105 }, (_, i) => ({
      index: String(i + 1),
      status: "approved" as const,
      stale: false,
    })),
    record: {
      runId: "hist-obs",
      multisig: fx.multisigAddr,
      trigger: "schedule",
      at: historicalBase + 500,
      policyHash: oldPolicy.hash,
      inputsHash: oldPolicy.hash,
      inputs: [],
      evaluations: [breachEval],
      options: [],
      status: "advised",
    },
  });

  // Also verify pure retirement: rejected/cancelled/closed proposals retire immediately from trackedProposalIndexes.
  const retiredCheckEvents: AuditEvent[] = [
    ...store.readEvents(fx.multisigAddr),
    {
      kind: "run",
      resolution: "advised",
      observedProposals: Array.from({ length: 50 }, (_, i) => ({ index: String(i + 1), status: "rejected" as const, stale: false })),
      closedProposals: Array.from({ length: 55 }, (_, i) => String(i + 51)),
      record: {
        runId: "hist-retire-check",
        multisig: fx.multisigAddr,
        trigger: "schedule",
        at: historicalBase + 600,
        policyHash: newPolicy.hash,
        inputsHash: newPolicy.hash,
        inputs: [],
        evaluations: [breachEval],
        options: [],
        status: "advised",
      },
    },
  ];
  assert.deepEqual(trackedProposalIndexes(retiredCheckEvents), [], "rejected and closed historical proposals must be retired");

  // Enforce the exact SolanaRpc 100-account readVerified limit and simulate multisig transactionIndex = 105
  // (all 105 historical proposals created earlier and now closed on chain).
  const batchSizes: number[] = [];
  const batchAddrs: Address[][] = [];
  const baseMultisigAcc = await fx.rpcHarness.rpc.getAccount(fx.multisigAddr);
  assert.ok(baseMultisigAcc);
  // Patch the Squads Multisig Borsh transactionIndex (offset 8+32+32+2+4 = 78, u64 LE) to 105 for the read test.
  const patchedBytes = Buffer.from(baseMultisigAcc.dataB64, "base64");
  patchedBytes.writeBigUInt64LE(105n, 78);
  const patchedMultisigAcc = { ...baseMultisigAcc, dataB64: patchedBytes.toString("base64") };

  const cappedRpc: Rpc = {
    ...fx.rpcHarness.rpc,
    async getAccount(addr) {
      if (addr === fx.multisigAddr) return patchedMultisigAcc;
      return null;
    },
    async getAccounts(addrs) {
      return addrs.map((a) => (a === fx.multisigAddr ? patchedMultisigAcc : null));
    },
    async readVerified(addresses) {
      batchSizes.push(addresses.length);
      batchAddrs.push([...addresses]);
      if (addresses.length > MAX_VERIFIED_READ_ACCOUNTS) {
        throw new Error("Verification supports at most 100 accounts per snapshot");
      }
      const accounts = addresses.map((a) => (a === fx.multisigAddr ? patchedMultisigAcc : null));
      const receipts = accounts.flatMap((a) =>
        a
          ? [{
              address: a.address,
              slot: a.slot,
              dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex"),
            }]
          : [],
      );
      return { accounts, read: { match: true, endpoints: ["http://local-rpc-1.test", "http://local-rpc-2.test"], accounts: receipts } };
    },
  };

  // Direct readVerifiedChunked test with 105 addresses:
  const chunked = await readVerifiedChunked(cappedRpc, Array.from({ length: 105 }, () => fx.multisigAddr), {}, "test");
  assert.equal(chunked.length, 105);
  assert.deepEqual(batchSizes, [100, 5]);
  batchSizes.length = 0;
  batchAddrs.length = 0;

  // Run the full runner under observePolicy (version 2, mayPropose: false) with 105 unclosed-in-store
  // historical proposals: it must chunk readVerified into [100, 5], confirm all 105 closed, persist
  // closedProposals, and NOT permanently block!
  const observePolicy = await signedPolicy(fx.multisigAddr, fx.human1, {
    version: 2,
    agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["swap"] },
  });
  const runnerObserve = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: cappedRpc,
    source: {
      snapshot: (m) => loadSquadron(cappedRpc, m, { agentKeys: [fx.agent.address] }),
      balances: async () => thinBreachBalances(fx.vault0),
      positions: async () => [],
    },
    policy: () => observePolicy,
    coingecko: makeCoinGecko(() => NOW),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => NOW,
  });

  const r1 = await runnerObserve.run("schedule");
  assert.equal(r1?.status, "advised");
  assert.ok(batchSizes.length >= 2, "expected chunked readVerified calls");
  assert.ok(batchSizes.every((n) => n <= MAX_VERIFIED_READ_ACCOUNTS), `batch size exceeded 100: ${JSON.stringify(batchSizes)}`);
  assert.ok(batchSizes.includes(100) && batchSizes.includes(5), `expected [100, 5] proposal chunks in ${JSON.stringify(batchSizes)}`);

  // After Run 1 persisted closedProposals for all 105 indexes, trackedProposalIndexes retires ALL 105!
  const afterEvents = store.readEvents(fx.multisigAddr);
  assert.deepEqual(trackedProposalIndexes(afterEvents), [], "all 105 confirmed-closed historical proposals must be retired");
  assert.equal(
    computeBlockedBreaches(afterEvents, { policyHash: newPolicy.hash, onChainProposals: [] }).has("runway"),
    false,
    "newPolicy must not be blocked after 105 historical closed proposals are reconciled",
  );

  // Run 2 issues zero proposal-PDA readVerified calls (every readVerified call is only for the multisig account).
  batchSizes.length = 0;
  batchAddrs.length = 0;
  await runnerObserve.run("schedule");
  assert.ok(
    batchAddrs.every((addrs) => addrs.every((a) => a === fx.multisigAddr)),
    `Run 2 must not re-read any of the 105 retired closed proposal PDAs; got ${JSON.stringify(batchAddrs)}`,
  );
});

test("AG-20: AgentRunner coalesces concurrent watcher bursts to at most 1 in-flight + 1 queued and throttles rapid sequential watcher runs", async () => {
  const fx = setupSquadron();
  const pol = await signedPolicy(fx.multisigAddr, fx.human1, {
    agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] },
  });
  const store = new FileAuditStore(join(tempDir("agt02-ag20-"), "audit"));
  let now = NOW;
  let priceCalls = 0;
  const cg = makeCoinGecko(() => now);
  const countingCg: MarketData = {
    ...cg,
    async prices(mints) {
      priceCalls++;
      return cg.prices(mints);
    },
  };

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    policySignatures: (p) => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
    coingecko: countingCg,
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    now: () => now,
  });

  // 1. 25 simultaneous watcher events coalesce into at most 2 runs (1 in-flight + 1 coalesced queued).
  await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      runner.handleWatcherEvent({ kind: "watcher.proposal", multisig: fx.multisigAddr, detail: `proposal:${100 + i}` }),
    ),
  );
  const runsAfterBurst = store.listRuns(fx.multisigAddr, { limit: 100 });
  assert.ok(
    runsAfterBurst.length <= 2 && priceCalls <= 2,
    `25 concurrent watcher events produced ${runsAfterBurst.length} runs and ${priceCalls} price calls`,
  );

  // 2. Rapid sequential watcher events inside DEFAULT_MIN_WATCHER_RUN_INTERVAL_MS (5_000 ms) are throttled.
  const countBeforeThrottle = runsAfterBurst.length;
  for (let i = 0; i < 10; i++) {
    now += 100;
    const skipped = await runner.handleWatcherEvent({ kind: "watcher.balance", multisig: fx.multisigAddr, detail: `seq:${i}` });
    assert.equal(skipped, null);
  }
  assert.equal(store.listRuns(fx.multisigAddr, { limit: 100 }).length, countBeforeThrottle);

  // 3. Explicit runNow bypasses the watcher minimum interval, and advancing past 5_000 ms unblocks watcher triggers.
  const manual = await runner.run("runNow");
  assert.equal(manual?.status, "advised");
  assert.equal(store.listRuns(fx.multisigAddr, { limit: 100 }).length, countBeforeThrottle + 1);

  now += 5_000;
  const afterInterval = await runner.handleWatcherEvent({ kind: "watcher.balance", multisig: fx.multisigAddr, detail: "after-interval" });
  assert.equal(afterInterval?.status, "advised");
  assert.equal(store.listRuns(fx.multisigAddr, { limit: 100 }).length, countBeforeThrottle + 2);
});

test("AG-11: closed stale proposal uses stored last observed state while unobserved close stays rejected for this episode and says so in the run record", async () => {
  // 1. Pure classifyClosedProposal checks: last observed draft/active + on-chain stale -> stale;
  //    unobserved close, approved close, and unfinished lookup still fail closed as rejected.
  assert.equal(
    classifyClosedProposal({ observed: { index: "5", status: "active", stale: false }, isStale: true }),
    "stale",
    "last observed active + staleTransactionIndex >= index must classify as stale",
  );
  assert.equal(
    classifyClosedProposal({ observed: { index: "5", status: "draft", stale: false }, isStale: true }),
    "stale",
    "last observed draft + staleTransactionIndex >= index must classify as stale",
  );
  assert.equal(
    classifyClosedProposal({ observed: { index: "5", status: "active", stale: false }, isStale: false }),
    "rejected",
    "non-stale active close without execute proof must still fail closed as rejected",
  );
  assert.equal(
    classifyClosedProposal({ observed: { index: "5", status: "approved", stale: false }, isStale: true }),
    "rejected",
    "AG-13 invariant: approved cannot close as stale; without execute proof it stays rejected",
  );
  assert.equal(
    classifyClosedProposal({ observed: undefined, isStale: true }),
    "rejected",
    "unobserved close must stay rejected for this episode (fail closed)",
  );
  assert.equal(
    classifyClosedProposal({ observed: { index: "5", status: "active", stale: false }, isStale: true, lookupUnfinished: true }),
    "rejected",
    "unfinished lookup must fail closed even for previously observed active proposal",
  );

  // 2. LiteSVM end-to-end Subcase A: proposal #1 observed Active (stale: false) on Run 2, then
  //    routine config change #2 makes it stale and someone closes it before Run 3 -> unblocks!
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    const store = new FileAuditStore(join(tempDir("agt02-ag11-stale-obs-"), "audit"));
    let now = NOW;
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Run 2 sees #1 on chain as Active (not yet stale) and stores that observation in the append-only log.
    now += 60_000;
    const r2 = await runner.run("runNow");
    assert.equal(r2?.status, "advised");
    const eventsAfterRun2 = store.readEvents(fx.multisigAddr);
    assert.ok(
      eventsAfterRun2.some(
        (ev) => ev.kind === "run" && ev.observedProposals?.some((o) => o.index === "1" && o.status === "active" && o.stale === false),
      ),
      "Run 2 must persist the observed non-stale active state in the append-only store",
    );

    // Members execute a routine config change (#2) advancing staleTransactionIndex = 2, then anyone closes #1.
    const cfgCreate = multisig.instructions.configTransactionCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
      actions: [{ __kind: "SetTimeLock", newTimeLock: 30 }],
    });
    const cfgProp = multisig.instructions.proposalCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    const cfgApprove = multisig.instructions.proposalApprove({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
    });
    const cfgExec = multisig.instructions.configTransactionExecute({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cfgCreate, cfgProp, cfgApprove, cfgExec], "ag11-cfg-2"));
    advance(fx.svm);

    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "ag11-close-1"));
    assert.equal(fx.onChainProposalStatus(1n), null);

    // Run 3 uses the stored last observed `active` state + on-chain staleTransactionIndex=2 -> treats as stale -> proposes #3!
    now += 60_000;
    const r3 = await runner.run("runNow");
    assert.equal(r3?.status, "proposed", "closed stale proposal last observed active must unblock instead of being treated as rejected");
    assert.equal(r3?.proposal?.index, "3");
  }

  // 3. LiteSVM end-to-end Subcase B: unobserved close (config change + close before any run observed #1)
  //    stays blocked as "rejected for this episode" (fail closed) AND explicitly says so in the run record.
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    const store = new FileAuditStore(join(tempDir("agt02-ag11-unobs-"), "audit"));
    let now = NOW;
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: makeSwapPlanner().planner,
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Immediately make stale + close BEFORE Run 2 ever observes #1.
    const cfgCreate = multisig.instructions.configTransactionCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
      actions: [{ __kind: "SetTimeLock", newTimeLock: 30 }],
    });
    const cfgProp = multisig.instructions.proposalCreate({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      creator: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    const cfgApprove = multisig.instructions.proposalApprove({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
    });
    const cfgExec = multisig.instructions.configTransactionExecute({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 2n,
      member: fx.human1.keypair.publicKey,
      rentPayer: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [cfgCreate, cfgProp, cfgApprove, cfgExec], "ag11-unobs-cfg-2"));
    advance(fx.svm);

    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "ag11-unobs-close-1"));
    assert.equal(fx.onChainProposalStatus(1n), null);

    now += 60_000;
    const r2 = await runner.run("runNow");
    assert.equal(r2?.status, "advised", "unobserved close must fail closed and not re-propose");
    assert.equal(r2?.proposal, undefined);
    assert.ok(
      r2?.error && /unobserved/i.test(r2.error) && /rejected for this episode/i.test(r2.error),
      `unobserved close must say so in the run record; got: ${String(r2?.error)}`,
    );
  }
});

test("AG-24: runner remembers decided outcomes, persists incremental lookup cursors, enforces bounded lookup budget, records lookup unfinished and continues with other rules", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const pol = await signedPolicy(fx.multisigAddr, fx.human1, {
    version: 1,
    agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap"] },
  });
  const store = new FileAuditStore(join(tempDir("agt02-ag24-budget-"), "audit"));
  let now = NOW;

  // Track every executeSignature call and its hint (cursor + budget).
  const lookupCalls: { index: string; hint: ExecuteSignatureLookupHint | undefined }[] = [];
  const cursorSig1 = "2".repeat(88);
  const cursorSig2 = "3".repeat(88);
  let phase: "unfinished-1" | "decided-rejected" = "unfinished-1";

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: fx.rpcHarness.rpc,
    source: fx.source(multiBreachBalances(fx.vault0)),
    policy: () => pol,
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    lookupRpcCallBudget: 12,
    lookupMaxSignaturesPerProposal: 20,
    executeSignature: (idx, hint) => {
      lookupCalls.push({ index: idx, hint });
      if (phase === "unfinished-1") {
        // Consume the run lookup budget and return unfinished with a cursor for #1.
        assert.ok(hint?.budget, "runner must pass a shared per-run lookup budget");
        assert.equal(hint!.budget!.maxCalls, 12);
        assert.equal(hint?.maxSignatures, 20);
        hint!.budget!.tryConsume(12);
        const cursor: ExecuteLookupCursor = {
          index: idx,
          proposal: { primaryBefore: cursorSig1, secondaryBefore: cursorSig1, primaryDone: false, secondaryDone: false },
          transaction: { primaryBefore: cursorSig2, secondaryBefore: cursorSig2, primaryDone: false, secondaryDone: false },
          scannedSignatures: 20,
        };
        return { status: "unfinished", cursor, reason: "run lookup RPC budget (12 calls) spent" };
      }
      return { status: "rejected" };
    },
    now: () => now,
  });

  // Run 1: multiBreachBalances breaches BOTH `runway` and `singleAsset:SOL`; runner proposes #1 for `runway` first.
  const r1 = await runner.run("schedule");
  assert.equal(r1?.status, "proposed");
  assert.equal(r1?.proposal?.index, "1");
  const firstBreachOption = r1!.chosen!.id;
  assert.ok(firstBreachOption.startsWith("swap.runway."), `expected runway first, got ${firstBreachOption}`);

  // Reject and close #1 before Run 2 (so #1 is closed and undecided when Run 2 starts).
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [
    multisig.instructions.proposalReject({ multisigPda: fx.squad.multisigPda, transactionIndex: 1n, member: fx.human1.keypair.publicKey }),
  ], "ag24-rej-1"));
  requireSuccess(sendV0(fx.svm, fx.human2.keypair, [fx.human2.keypair], [
    multisig.instructions.proposalReject({ multisigPda: fx.squad.multisigPda, transactionIndex: 1n, member: fx.human2.keypair.publicKey }),
  ], "ag24-rej-2"));
  requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [
    multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    }),
  ], "ag24-close-1"));
  assert.equal(fx.onChainProposalStatus(1n), null);

  // Run 2: lookup for #1 hits budget -> records "lookup unfinished", keeps `runway` blocked (fail closed),
  // persists the incremental scan cursor, AND CONTINUES with the OTHER breached rule (`singleAsset:SOL`) to propose #2!
  now += 60_000;
  const r2 = await runner.run("runNow");
  assert.equal(r2?.status, "proposed", "unfinished lookup for runway must NOT stop the other rule (singleAsset:SOL) from proposing");
  assert.equal(r2?.proposal?.index, "2");
  assert.ok(r2!.chosen!.id.startsWith("swap.singleasset."), `expected other rule to propose, got ${r2!.chosen!.id}`);
  assert.ok(
    r2?.error && /lookup unfinished/i.test(r2.error),
    `Run 2 record must mention "lookup unfinished"; got: ${String(r2?.error)}`,
  );
  assert.equal(lookupCalls.length, 1);
  const storedCursors = executeLookupCursorMap(store.readEvents(fx.multisigAddr));
  assert.equal(storedCursors.get("1")?.proposal.primaryBefore, cursorSig1);
  assert.equal(storedCursors.get("1")?.transaction.primaryBefore, cursorSig2);

  // Run 3: resumes #1 from the stored cursor (passing hint.cursor!) and decides `rejected` in the append-only store.
  phase = "decided-rejected";
  now += 60_000;
  const r3 = await runner.run("runNow");
  assert.equal(r3?.status, "advised");
  assert.equal(lookupCalls.length, 2);
  assert.equal(lookupCalls[1]!.index, "1");
  assert.equal(lookupCalls[1]!.hint?.cursor?.proposal.primaryBefore, cursorSig1, "Run 3 must resume from persisted proposal cursor");
  assert.equal(lookupCalls[1]!.hint?.cursor?.transaction.primaryBefore, cursorSig2, "Run 3 must resume from persisted transaction cursor");

  // Run 4 & Run 5: #1 is now decided (`rejected`) in the append-only store -> NEVER looked up again!
  now += 60_000;
  const r4 = await runner.run("runNow");
  assert.equal(r4?.status, "advised");
  now += 60_000;
  const r5 = await runner.run("runNow");
  assert.equal(r5?.status, "advised");
  assert.equal(lookupCalls.length, 2, "once a proposal's final state is decided, runner must NEVER look it up again");
});

test("AG-24: AgentRunner enforces runDeadlineMs by aborting hung RPC calls, releasing the run slot, and recording the timeout", async () => {
  const fx = setupSquadron({ threshold: 1, timeLock: 0 });
  const pol = await signedPolicy(fx.multisigAddr, fx.human1, {
    version: 1,
    agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] },
  });
  const store = new FileAuditStore(join(tempDir("agt02-ag24-deadline-"), "audit"));
  let now = NOW;
  let hangRpc = true;

  const hangingRpc: Rpc = {
    ...fx.rpcHarness.rpc,
    readVerified: (addresses, o) => {
      if (hangRpc) return new Promise(() => {});
      return fx.rpcHarness.rpc.readVerified(addresses, o);
    },
  };

  const runner = createAgentRunner({
    multisig: fx.multisigAddr,
    agentKey: fx.agent.address,
    rpc: hangingRpc,
    source: fx.source(thinBreachBalances(fx.vault0)),
    policy: () => pol,
    coingecko: makeCoinGecko(() => now),
    swap: makeSwapPlanner().planner,
    store,
    signStep: signerFromAgentSigner(fx.agent.signer()),
    runDeadlineMs: 80,
    now: () => now,
  });

  const startedAt = Date.now();
  const r1 = await runner.run("runNow");
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_000, `hung run must abort promptly at runDeadlineMs, took ${elapsedMs} ms`);
  assert.equal(r1?.status, "error");
  assert.ok(r1?.error && /timed out/i.test(r1.error), `expected timeout recorded in run error, got: ${String(r1?.error)}`);
  assert.equal(runner.isBusy, false, "run slot must be released immediately after deadline timeout");

  const storedRuns = store.listRuns(fx.multisigAddr, { limit: 10 });
  assert.equal(storedRuns.length, 1);
  assert.equal(storedRuns[0]!.status, "error");
  assert.ok(storedRuns[0]!.error && /timed out/i.test(storedRuns[0]!.error));

  // Unhang RPC: a subsequent run works cleanly (slot was not wedged).
  hangRpc = false;
  now += 60_000;
  const r2 = await runner.run("runNow");
  assert.equal(r2?.status, "advised");
});

test("AG-27: transient lookup failure or inconclusive not-found stays undecided (never stored as terminal rejected), retries within budget, reports after 5 attempts, and unblocks once positively verified", async () => {
  // Helper to create a squadron where #1 is proposed, observed Approved, then executed and closed on chain.
  const prepareApprovedExecutedClosed = async (label: string) => {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, {
      version: 1,
      agent: { mayPropose: true, maxProposalsPerDay: 5, actions: ["swap", "alert"] },
    });
    const store = new FileAuditStore(join(tempDir(label), "audit"));
    let now = NOW;
    const notifications: AgentRunnerNotification[] = [];
    const lookupHints: ExecuteSignatureLookupHint[] = [];
    let mode: "transient" | "not-found" | "executed" = "transient";
    let execSig: Sig = "1".repeat(88);

    const executableSwap = (recipient: PublicKey) => async (r: SwapPlanRequest): Promise<InnerPlan> => ({
      vaultIndex: r.env.vaultIndex,
      instructions: [{
        programId: SystemProgram.programId.toBase58(),
        keys: [
          { pubkey: r.env.vault, isSigner: true, isWritable: true },
          { pubkey: recipient.toBase58(), isSigner: false, isWritable: true },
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
    });
    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
      source: fx.source(thinBreachBalances(fx.vault0)),
      policy: () => pol,
      coingecko: makeCoinGecko(() => now),
      swap: executableSwap(Keypair.generate().publicKey),
      store,
      signStep: signerFromAgentSigner(fx.agent.signer()),
      onNotify: (n) => { notifications.push(n); },
      executeSignature: (idx, hint) => {
        if (hint) lookupHints.push(hint);
        if (mode === "executed") {
          return { status: "executed", executeSig: execSig };
        }
        if (mode === "not-found") {
          return { status: "not-found" };
        }
        return {
          status: "unfinished",
          transientError: true,
          reason: "secondary getTransaction returned null result for candidate transaction",
          cursor: hint?.cursor ?? {
            index: idx,
            proposal: { primaryDone: false, secondaryDone: false },
            transaction: { primaryDone: false, secondaryDone: false },
          },
        };
      },
      now: () => now,
    });

    // Run 1: proposes #1.
    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Approve #1 and let Run 2 observe it as Approved in the append-only store.
    requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
    now += 60_000;
    const r2 = await runner.run("schedule");
    assert.equal(r2?.status, "advised");
    assert.equal(observedProposalMap(store.readEvents(fx.multisigAddr)).get("1")?.status, "approved");

    // Execute and close #1 on LiteSVM; record the confirmed execute signature on fx.rpcHarness.
    requireSuccess(await execute(fx.svm, fx.squad, { transactionIndex: 1n, member: fx.human1.keypair }));
    const sigBase58 = "4".repeat(88);
    execSig = sigBase58;
    const baseGetStatuses = fx.rpcHarness.rpc.getSignatureStatuses.bind(fx.rpcHarness.rpc);
    fx.rpcHarness.rpc.getSignatureStatuses = async (sigs: Sig[]) => {
      const base = await baseGetStatuses(sigs);
      return sigs.map((s, i) =>
        s === execSig
          ? { signature: execSig, slot: Number(fx.svm.getClock().slot), confirmationStatus: "confirmed", err: null }
          : base[i] ?? null,
      );
    };
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [
      multisig.instructions.vaultTransactionAccountsClose({
        multisigPda: fx.squad.multisigPda,
        transactionIndex: 1n,
        rentCollector: fx.human1.keypair.publicKey,
      }),
    ], `${label}-close-1`));
    assert.equal(fx.onChainProposalStatus(1n), null);

    return {
      fx, store, runner, notifications, lookupHints,
      advanceNow: (ms: number) => { now += ms; },
      setMode: (m: "transient" | "not-found" | "executed") => { mode = m; },
    };
  };

  // Subcase A: transient failure on runs 1..4 stays undecided (never stored `rejected`), recovers on run 5 -> proposes #2!
  {
    const ctx = await prepareApprovedExecutedClosed("agt02-ag27-transient-");
    ctx.setMode("transient");
    for (let attempt = 1; attempt <= 4; attempt++) {
      ctx.advanceNow(60_000);
      const r = await ctx.runner.run("schedule");
      assert.equal(r?.status, "advised");
      assert.match(r?.error ?? "", /undecided/i);
      assert.equal(
        observedProposalMap(ctx.store.readEvents(ctx.fx.multisigAddr)).get("1")?.status,
        "approved",
        "transient failure must NEVER store proposal #1 as terminal rejected",
      );
      assert.equal(executeLookupCursorMap(ctx.store.readEvents(ctx.fx.multisigAddr)).get("1")?.undecidedAttempts, attempt);
    }
    assert.equal(ctx.notifications.filter((n) => n.eventId.startsWith("undecided-execute:")).length, 0);

    // Run 5: transient failure clears -> positively verifies executed -> proposes tranche 2 (#2)!
    ctx.setMode("executed");
    ctx.advanceNow(60_000);
    const recovered = await ctx.runner.run("schedule");
    assert.equal(recovered?.status, "proposed", "recovering from transient miss must immediately unblock tranche 2");
    assert.equal(recovered?.proposal?.index, "2");
    assert.equal(observedProposalMap(ctx.store.readEvents(ctx.fx.multisigAddr)).get("1")?.status, "executed");
  }

  // Subcase B: inconclusive `not-found` for 5 attempts (DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES) NEVER stores
  // terminal `rejected`, reports in the run record + emits a warning alert at attempt 5, pauses background
  // schedule retries on run 6, and STILL unblocks on explicit `runNow` once history becomes available!
  {
    assert.equal(DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES, 5);
    const ctx = await prepareApprovedExecutedClosed("agt02-ag27-notfound-");
    ctx.setMode("not-found");
    let attempt5Run = null;
    for (let attempt = 1; attempt <= DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES; attempt++) {
      ctx.advanceNow(60_000);
      const r = await ctx.runner.run("schedule");
      assert.equal(r?.status, "advised");
      assert.equal(
        observedProposalMap(ctx.store.readEvents(ctx.fx.multisigAddr)).get("1")?.status,
        "approved",
        `not-found attempt ${attempt} must NEVER store proposal #1 as terminal rejected`,
      );
      if (attempt === DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES) attempt5Run = r;
    }
    assert.match(attempt5Run?.error ?? "", /undecided after 5 attempts/i);
    const undecidedAlerts = ctx.notifications.filter((n) => n.eventId === `undecided-execute:${ctx.fx.multisigAddr}:1`);
    assert.equal(undecidedAlerts.length, 1, "attempt 5 must emit exactly one undecided alert");
    assert.equal(undecidedAlerts[0]!.type, "policy.breach");
    assert.equal(undecidedAlerts[0]!.severity, "warn");

    // Attempt 6 on background schedule: does NOT burn another lookup call, keeps breach blocked and notes undecided.
    const callsAt5 = ctx.lookupHints.length;
    assert.equal(callsAt5, 5);
    ctx.advanceNow(60_000);
    const run6Schedule = await ctx.runner.run("schedule");
    assert.equal(run6Schedule?.status, "advised");
    assert.match(run6Schedule?.error ?? "", /undecided after 5 attempts/i);
    assert.equal(ctx.lookupHints.length, callsAt5, "background schedule must stop burning lookup calls after 5 undecided attempts");

    // Once the transient issue clears, manual `runNow` still retries and unblocks tranche 2 (#2)!
    ctx.setMode("executed");
    ctx.advanceNow(60_000);
    const runNowRecovered = await ctx.runner.run("runNow");
    assert.equal(runNowRecovered?.status, "proposed", "manual runNow must still recover an undecided proposal after 5 attempts");
    assert.equal(runNowRecovered?.proposal?.index, "2");
    assert.equal(observedProposalMap(ctx.store.readEvents(ctx.fx.multisigAddr)).get("1")?.status, "executed");
  }
});
test("late pause, superseded policy and expired account evidence stop a pending proposal", async () => {
  for (const phase of ["stale account", "expired before signing", "superseded policy", "paused before signing", "paused during signing"]) {
    const fx = setupSquadron();
    let now = NOW;
    let paused = false;
    let withdrawn = false;
    let signed = 0;
    const pol = await signedPolicy(fx.multisigAddr, fx.human1);
    const balances = thinBreachBalances(fx.vault0);
    const source = fx.source(balances);
    source.balancesWithEvidence = async () => ({ balances, observedAt: phase === "stale account" ? NOW - 60_001 : NOW });
    source.positionsWithEvidence = async () => ({ positions: [], observedAt: NOW, sourceAt: NOW - 60_000 });
    const sign = signerFromAgentSigner(fx.agent.signer());
    const runner = createAgentRunner({
      multisig: fx.multisigAddr, agentKey: fx.agent.address, rpc: fx.rpcHarness.rpc,
      source, policy: () => withdrawn ? null : pol, isPaused: trigger => {
        assert.equal(trigger, "schedule");
        return paused;
      },
      policySignatures: p => [coSignPolicy(fx.multisigAddr, p, fx.human2)],
      coingecko: makeCoinGecko(() => now), swap: makeSwapPlanner().planner,
      store: new FileAuditStore(join(tempDir("agt02-final-check-"), "audit")),
      signStep: async (step, bytes) => {
        signed++;
        const result = await sign(step, bytes);
        if (phase === "paused during signing") paused = true;
        return result;
      },
      now: () => now,
      hooks: {
        afterAttemptPersisted() {
          if (phase === "expired before signing") now++;
          if (phase === "superseded policy") withdrawn = true;
          if (phase === "paused before signing") paused = true;
        },
      },
    });
    if (phase === "stale account") {
      const row = await runner.run("schedule");
      assert.equal(row?.status, "error");
      assert.match(row?.error ?? "", /treasury balances and positions could not be verified/i);
    } else {
      const row = await runner.run("schedule");
      assert.equal(row?.status, "error", phase);
      assert.match(row?.error ?? "", /expired|policy changed|agent paused/i);
    }
    assert.equal(signed, phase === "paused during signing" ? 1 : 0, phase);
    assert.equal(fx.rpcHarness.sent.length, 0, phase);
    assert.equal(fx.onChainTransactionIndex(), 0n, phase);
  }
});
