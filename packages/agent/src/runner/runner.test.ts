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
  FileAuditStore,
  computeBlockedBreaches,
  computeInputsHash,
  createAgentRunner,
  signerFromAgentSigner,
  verifyOnChainAgentPermissions,
} from "./server.ts";
import type { AgentRunnerNotification, AuditEvent } from "./server.ts";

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

  const pol = await signedPolicy(multisigAddr, voter1, { version: 1 });
  let coSigs: PolicySignature[] = [
    coSignPolicy(multisigAddr, pol, voter1), // duplicate of primary signer
    coSignPolicy(multisigAddr, pol, proposerBot), // Initiate-only, no Vote
    coSignPolicy(multisigAddr, pol, agent), // agent key never counts
  ];
  let now = NOW;
  let signCalls = 0;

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
    now: () => now,
  });

  // Only 1 valid voting human signature on a 2-of-2 squadron: advises only, explains why, proposes nothing.
  const r1 = await runner.run("schedule");
  assert.ok(r1);
  AgentRunRecordSchema.parse(r1);
  assert.equal(r1.status, "advised");
  assert.equal(r1.proposal, undefined);
  assert.ok(r1.options.length > 0, "advice record still surfaces sized options");
  assert.match(r1.error ?? "", /waiting for 1 more signature/i);
  assert.equal(signCalls, 0);
  assert.equal(rpcHarness.sent.length, 0);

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

test("AG-11: executed proposal closed before next run unblocks from store observation or confirmed execute signature, never from absence alone", () => {
  const MULTISIG = "11111111111111111111111111111112";
  const POLICY = "a".repeat(64);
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

  // Absence of the account alone (no approved/executed observation, no confirmed execute signature) stays blocked as rejected-episode.
  const absenceOnly = computeBlockedBreaches(baseEvents, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
  });
  assert.equal(absenceOnly.get("runway")?.reason, "rejected-episode");

  // With run-2 having recorded `approved` in observedProposals, confirmed closure means executed -> unblocks tranche 2.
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
  const afterApprovedClose = computeBlockedBreaches(eventsWithApproved, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
  });
  assert.equal(afterApprovedClose.has("runway"), false, "closed proposal last observed approved must unblock tranche 2");

  // If NOT confirmed closed (e.g. GPA omission), last observed approved MUST stay blocked as open-proposal!
  const omittedWhileApproved = computeBlockedBreaches(eventsWithApproved, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
  });
  assert.equal(omittedWhileApproved.get("runway")?.reason, "open-proposal");

  // With confirmed execute transaction signature status (`executedIndexes`), even without prior `approved` run, unblocks!
  const withConfirmedExecuteSig = computeBlockedBreaches(baseEvents, {
    policyHash: POLICY,
    staleTransactionIndex: "0",
    onChainProposals: [],
    closedIndexes: new Set(["5"]),
    executedIndexes: new Set(["5"]),
  });
  assert.equal(withConfirmedExecuteSig.has("runway"), false);
});

test("AG-11: LiteSVM end-to-end — tranche 1 executed and closed between runs unblocks tranche 2 via approved observation or confirmed execute signature", async () => {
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

  // Subcase A: Run 2 observes Approved (time lock pending); then execute + accounts close happen before Run 3 -> tranche 2 proposed!
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 60 });
    const store = new FileAuditStore(join(tempDir("agt02-ag11-appr-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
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
      now: () => now,
    });

    const r1 = await runner.run("schedule");
    assert.equal(r1?.status, "proposed");
    assert.equal(r1?.proposal?.index, "1");

    // Human approves #1 while time lock is pending; Run 2 observes and records `approved`.
    requireSuccess(approve(fx.svm, fx.squad, 1n, fx.human1.keypair));
    assert.equal(fx.onChainProposalStatus(1n), "Approved");
    now += 10_000;
    const r2 = await runner.run("schedule");
    assert.equal(r2?.status, "advised");
    const run2Event = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === r2?.runId);
    assert.ok(run2Event && run2Event.kind === "run" && run2Event.observedProposals?.some((o) => o.index === "1" && o.status === "approved"));

    // Advance time lock, execute #1, and immediately close #1's accounts before Run 3.
    advance(fx.svm, { secs: 120n });
    requireSuccess(await execute(fx.svm, fx.squad, { transactionIndex: 1n, member: fx.human1.keypair }));
    assert.equal(fx.onChainProposalStatus(1n), "Executed");
    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "close-executed-1"));
    assert.equal(fx.onChainProposalStatus(1n), null, "executed proposal #1 accounts are closed");

    // Run 3 unblocks tranche 2!
    now += 60_000;
    const r3 = await runner.run("schedule");
    assert.equal(r3?.status, "proposed");
    assert.equal(r3?.proposal?.index, "2");
  }

  // Subcase B: Approve + execute + close ALL happen between Run 1 and Run 2 (never observed `approved`).
  // Unblocks only once the execute transaction signature status is confirmed, never from absence alone.
  {
    const fx = setupSquadron({ threshold: 1, timeLock: 0 });
    const store = new FileAuditStore(join(tempDir("agt02-ag11-sig-"), "audit"));
    const pol = await signedPolicy(fx.multisigAddr, fx.human1, { version: 1 });
    let now = NOW;
    let knownExecSig: Sig | null = null;

    const runner = createAgentRunner({
      multisig: fx.multisigAddr,
      agentKey: fx.agent.address,
      rpc: fx.rpcHarness.rpc,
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
    const execRes = await execute(fx.svm, fx.squad, { transactionIndex: 1n, member: fx.human1.keypair });
    requireSuccess(execRes);
    const execSig = "5".repeat(88);
    const closeIx = multisig.instructions.vaultTransactionAccountsClose({
      multisigPda: fx.squad.multisigPda,
      transactionIndex: 1n,
      rentCollector: fx.human1.keypair.publicKey,
    });
    requireSuccess(sendV0(fx.svm, fx.human1.keypair, [fx.human1.keypair], [closeIx], "close-fast-1"));
    assert.equal(fx.onChainProposalStatus(1n), null);

    // Unknown or failed execute signature -> does NOT unblock from account absence alone.
    knownExecSig = execSig;
    fx.rpcHarness.statuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: "InstructionError" });
    now += 30_000;
    const rFailedSig = await runner.run("schedule");
    assert.equal(rFailedSig?.status, "advised");
    assert.equal(fx.onChainTransactionIndex(), 1n);

    // Once rpc.getSignatureStatuses confirms err === null & confirmed -> unblocks and proposes tranche 2!
    fx.rpcHarness.statuses.set(execSig, { signature: execSig, slot: 10, confirmationStatus: "confirmed", err: null });
    now += 30_000;
    const rConfirmed = await runner.run("schedule");
    assert.equal(rConfirmed?.status, "proposed");
    assert.equal(rConfirmed?.proposal?.index, "2");
    const confirmedEvent = store.readEvents(fx.multisigAddr).find((e) => e.kind === "run" && e.record.runId === rConfirmed?.runId);
    assert.ok(confirmedEvent && confirmedEvent.kind === "run" && confirmedEvent.observedProposals?.some((o) => o.index === "1" && o.status === "executed" && o.executeSig === execSig));
  }
});
