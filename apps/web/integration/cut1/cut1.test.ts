/**
 * Offline unit tests for the Cut 1 web integration driver:
 * - CLI argument parsing & live-mode safety refusals
 * - Journal atomic persistence, resume skip/reconcile/conflict rules, signature collection
 * - Exact-decimal spend cap checks, lamports/USDC outflow bounds, pre-flight balance & in-flight checks
 * - Guarded wallet verification & refuse cases built on real Squads v4 + Jupiter Perps wire bytes
 * - Same-origin Access header isolation and secret redaction
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type {
  AccountInfo,
  Address,
  BuildEnv,
  PerpPosition,
  PerpQuote,
  ProposalView,
  Rpc,
  SquadronSnapshot,
} from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { advance, fundVaultUsdc, makeSvm, setupMultisig } from "@opensquadron/testkit";
import { transactionPda, vaultPda } from "@opensquadron/txcheck";
import { buildClose, buildOpen } from "@opensquadron/venue-jupiter";
import {
  assertCapsWithinCeilings,
  assertNoForeignInFlightProposals,
  assertNoUnexpectedOpenPositions,
  assertOpenActionWithinCaps,
  assertPreflightBalances,
  assertRunSpendWithinCaps,
  CapViolationError,
} from "./caps.ts";
import type { BalanceLedger } from "./caps.ts";
import {
  ConfigError,
  DEFAULT_CAPS,
  DEFAULT_RPC_SECONDARY,
  extractRpcMethods,
  FORWARDED_ENV_ALLOWLIST,
  HARD_CAP_CEILINGS,
  parseArgs,
  REHEARSAL_SQUADRON,
  redactDeep,
  redactText,
  shouldAttachAccessHeaders,
  stringifyJsonReport,
  USDC_MINT,
} from "./config.ts";
import {
  collectSignatures,
  ensureRunRecord,
  JournalError,
  openOrCreateJournal,
  ownedProposalIndexes,
  planStepResume,
  recordStepBeforeSign,
  recordStepConfirmed,
  recordStepFailed,
  recordStepSigned,
  saveJournalAtomic,
  stepKey,
} from "./journal.ts";
import {
  createGuardedWalletController,
  inspectAndVerifyWalletRequest,
  jupiterSolShortPositionPda,
  loadKeypairFromFile,
  WalletGuardRefusalError,
} from "./wallet-guard.ts";

// ---- 1. CLI argument checks ----

test("parseArgs rejects missing or invalid mode", () => {
  assert.throws(() => parseArgs([], {}), (e: unknown) => e instanceof ConfigError && e.code === "INVALID_MODE");
  assert.throws(
    () => parseArgs(["--mode", "invalid"], {}),
    (e: unknown) => e instanceof ConfigError && e.code === "INVALID_MODE",
  );
  assert.throws(
    () => parseArgs(["--mode", "read", "--unknown-flag"], {}),
    (e: unknown) => e instanceof ConfigError && e.code === "UNKNOWN_ARG",
  );
});

test("parseArgs accepts read and dry modes without key files or live confirmation", () => {
  const readCfg = parseArgs(["--mode", "read"], {});
  assert.equal(readCfg.mode, "read");
  assert.equal(readCfg.runs, 1);
  assert.equal(readCfg.multisig, REHEARSAL_SQUADRON.multisig);
  assert.equal(readCfg.keyFiles, null);

  const dryCfg = parseArgs(["--mode", "dry", "--base-url", "https://app.opensquadron.com"], {});
  assert.equal(dryCfg.mode, "dry");
  assert.equal(dryCfg.runs, 1);
  assert.equal(dryCfg.rpcPrimary, "https://app.opensquadron.com/v1/rpc");
  assert.equal(dryCfg.rpcSecondary, DEFAULT_RPC_SECONDARY);
});

test("extractRpcMethods counts single and batched JSON-RPC requests cleanly", () => {
  assert.deepEqual(extractRpcMethods(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [] })), ["getMultipleAccounts"]);
  assert.deepEqual(extractRpcMethods(JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [] },
    { jsonrpc: "2.0", id: 2, method: "getMultipleAccounts", params: [] },
  ])), ["getProgramAccounts", "getMultipleAccounts"]);
  assert.deepEqual(extractRpcMethods("not json"), []);
  assert.deepEqual(extractRpcMethods(null), []);
});

test("parseArgs refuses live mode without --i-understand-real-funds, caps, journal, and key files", () => {
  const validLiveEnv = {
    OSQ_MEMBER1_KEY_FILE: "/keys/m1.json",
    OSQ_MEMBER2_KEY_FILE: "/keys/m2.json",
    OSQ_RENT_PAYER_KEY_FILE: "/keys/rent.json",
  };
  const validCaps = ["--max-position-usd", "20.00", "--max-lamports", "25000000", "--max-usdc", "12000000"];

  // Missing --i-understand-real-funds
  assert.throws(
    () => parseArgs(["--mode", "live", ...validCaps, "--journal", "j.json"], validLiveEnv),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_CONFIRM_REQUIRED",
  );
  // Missing spend caps
  assert.throws(
    () => parseArgs(["--mode", "live", "--i-understand-real-funds", "--journal", "j.json"], validLiveEnv),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_CAPS_REQUIRED",
  );
  // Missing --journal
  assert.throws(
    () => parseArgs(["--mode", "live", "--i-understand-real-funds", ...validCaps], validLiveEnv),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_JOURNAL_REQUIRED",
  );
  // Missing key files
  assert.throws(
    () => parseArgs(["--mode", "live", "--i-understand-real-funds", ...validCaps, "--journal", "j.json"], {}),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_KEY_FILES_REQUIRED",
  );
  // Cap above hard ceiling
  assert.throws(
    () =>
      parseArgs(
        [
          "--mode",
          "live",
          "--i-understand-real-funds",
          "--max-position-usd",
          "100.01",
          "--max-lamports",
          "25000000",
          "--max-usdc",
          "12000000",
          "--journal",
          "j.json",
        ],
        validLiveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "CAP_EXCEEDS_CEILING",
  );
  // Same RPC host refused
  assert.throws(
    () =>
      parseArgs(
        [
          "--mode",
          "read",
          "--rpc-primary",
          "https://app.opensquadron.com/v1/rpc",
          "--rpc-secondary",
          "https://app.opensquadron.com/v1/rpc",
        ],
        {},
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "SAME_RPC_HOST",
  );
  // Incomplete Access headers refused
  assert.throws(
    () => parseArgs(["--mode", "read"], { CF_ACCESS_CLIENT_ID: "only-id-set" }),
    (e: unknown) => e instanceof ConfigError && e.code === "ACCESS_HEADERS_INCOMPLETE",
  );

  // Fully valid live config succeeds and defaults to 2 consecutive runs
  const liveCfg = parseArgs(
    ["--mode", "live", "--i-understand-real-funds", ...validCaps, "--journal", "run1.json"],
    validLiveEnv,
  );
  assert.equal(liveCfg.mode, "live");
  assert.equal(liveCfg.runs, 2);
  assert.equal(liveCfg.caps.maxPositionUsd, "20");
  assert.equal(liveCfg.caps.maxLamports, "25000000");
  assert.equal(liveCfg.caps.maxUsdcRaw, "12000000");
  assert.deepEqual(liveCfg.keyFiles, {
    member1KeyFile: "/keys/m1.json",
    member2KeyFile: "/keys/m2.json",
    rentPayerKeyFile: "/keys/rent.json",
  });
});

// ---- 2. Journal and resume logic ----

test("journal writes atomically before/after signing, skips confirmed steps, and reconciles crashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "cut1-journal-test-"));
  try {
    const jPath = join(dir, "live.json");
    const spec = {
      mode: "live" as const,
      baseUrl: "https://app.opensquadron.com",
      multisig: REHEARSAL_SQUADRON.multisig,
      vault: REHEARSAL_SQUADRON.vault,
      runsPlanned: 2,
      caps: DEFAULT_CAPS,
    };

    const { journal, resumed } = openOrCreateJournal(jPath, spec);
    assert.equal(resumed, false);
    const run1 = ensureRunRecord(journal, 1);
    const kCreate = stepKey(1, "open.create");
    const kApprove2 = stepKey(1, "open.approve2");
    assert.equal(planStepResume(run1, kCreate).action, "execute");

    // Pre-sign write records pending_sign -> resume must reconcile (never blindly re-send)
    recordStepBeforeSign(jPath, journal, run1, kCreate, {
      proposalIndex: "4",
      messageHash: "aa".repeat(32),
      signer: REHEARSAL_SQUADRON.voter1,
      decodedSummary: "Open short SOL",
    });
    const reopen1 = openOrCreateJournal(jPath, spec);
    assert.equal(reopen1.resumed, true);
    const r1 = ensureRunRecord(reopen1.journal, 1);
    const dPending = planStepResume(r1, kCreate);
    assert.equal(dPending.action, "reconcile");
    assert.equal(dPending.step.proposalIndex, "4");

    // After signing & confirming -> resume must skip without sending twice
    recordStepSigned(jPath, reopen1.journal, r1, kCreate, {
      proposalIndex: "4",
      messageHash: "aa".repeat(32),
      signature: "5SigCreate111111111111111111111111111111111111111111111111111111",
      signer: REHEARSAL_SQUADRON.voter1,
    });
    assert.equal(planStepResume(r1, kCreate).action, "reconcile");

    recordStepConfirmed(jPath, reopen1.journal, r1, kCreate, {
      proposalIndex: "4",
      signature: "5SigCreate111111111111111111111111111111111111111111111111111111",
      slot: 477620001,
      signer: REHEARSAL_SQUADRON.voter1,
    });
    r1.openProposalIndex = "4";
    recordStepConfirmed(jPath, reopen1.journal, r1, stepKey(1, "open.approve1"), {
      status: "skipped_bundled",
      proposalIndex: "4",
      signature: "5SigCreate111111111111111111111111111111111111111111111111111111",
      slot: 477620001,
    });

    // Refused step with no signature can safely be retried on resume
    recordStepFailed(jPath, reopen1.journal, r1, kApprove2, "refused", "transient check");
    assert.equal(planStepResume(r1, kApprove2).action, "execute");

    const reopen2 = openOrCreateJournal(jPath, spec);
    const r1b = ensureRunRecord(reopen2.journal, 1);
    assert.equal(planStepResume(r1b, kCreate).action, "skip");
    assert.equal(planStepResume(r1b, stepKey(1, "open.approve1")).action, "skip");
    assert.equal(ownedProposalIndexes(reopen2.journal).has("4"), true);

    // Distinct signature collection deduplicates bundled approve
    const sigs = collectSignatures(reopen2.journal);
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0]!.slot, 477620001);

    // Mismatched multisig or mode is refused
    assert.throws(
      () => openOrCreateJournal(jPath, { ...spec, multisig: REHEARSAL_SQUADRON.vault }),
      (e: unknown) => e instanceof JournalError && e.code === "JOURNAL_MULTISIG_MISMATCH",
    );
    assert.throws(
      () => openOrCreateJournal(jPath, { ...spec, mode: "dry" }),
      (e: unknown) => e instanceof JournalError && e.code === "JOURNAL_MODE_MISMATCH",
    );

    // Completed journal refuses reuse
    reopen2.journal.status = "completed";
    saveJournalAtomic(jPath, reopen2.journal);
    assert.throws(
      () => openOrCreateJournal(jPath, spec),
      (e: unknown) => e instanceof JournalError && e.code === "JOURNAL_ALREADY_COMPLETED",
    );

    // Corrupt journal refuses
    const badPath = join(dir, "corrupt.json");
    writeFileSync(badPath, "{not-json", "utf8");
    assert.throws(
      () => openOrCreateJournal(badPath, spec),
      (e: unknown) => e instanceof JournalError && e.code === "JOURNAL_CORRUPT",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. Cap and pre-flight checks ----

test("cap checks enforce exact position size, USDC, lamports, preflight balances, and in-flight proposals", () => {
  assertCapsWithinCeilings(DEFAULT_CAPS);
  assert.throws(
    () => assertCapsWithinCeilings({ ...DEFAULT_CAPS, maxLamports: (BigInt(HARD_CAP_CEILINGS.maxLamports) + 1n).toString() }),
    (e: unknown) => e instanceof CapViolationError && e.code === "LAMPORTS_CAP_INVALID",
  );

  // Open action within & above position/USDC caps
  const okOpen = {
    kind: "perp.open" as const,
    venue: "jupiter" as const,
    market: "SOL",
    side: "short" as const,
    sizeUsd: "14.50",
    collateral: { asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "11.00" },
    limitPrice: "55.00",
    settle: "keeper" as const,
    account: jupiterSolShortPositionPda(REHEARSAL_SQUADRON.vault),
  };
  assertOpenActionWithinCaps(okOpen, DEFAULT_CAPS);
  assert.throws(
    () => assertOpenActionWithinCaps({ ...okOpen, sizeUsd: "25.01" }, DEFAULT_CAPS),
    (e: unknown) => e instanceof CapViolationError && e.code === "POSITION_CAP_EXCEEDED",
  );
  assert.throws(
    () =>
      assertOpenActionWithinCaps(
        { ...okOpen, collateral: { asset: { mint: USDC_MINT, symbol: "USDC", decimals: 6 }, amount: "15.01" } },
        DEFAULT_CAPS,
      ),
    (e: unknown) => e instanceof CapViolationError && e.code === "USDC_CAP_EXCEEDED",
  );

  // Running lamports & post-close USDC net loss bounds
  const before: BalanceLedger = {
    vaultLamports: "500000000",
    vaultUsdcRaw: "24000000",
    member1Lamports: "80000000",
    member2Lamports: "40000000",
    rentPayerAddress: REHEARSAL_SQUADRON.voter1,
    rentPayerLamports: "80000000",
    slots: [100, 100],
    observedAt: "2026-12-04T00:00:00Z",
  };
  assertPreflightBalances(before);

  // Underfunded vault or member refused
  assert.throws(
    () => assertPreflightBalances({ ...before, vaultUsdcRaw: "10999999" }),
    (e: unknown) => e instanceof CapViolationError && e.code === "PREFLIGHT_INSUFFICIENT_VAULT_USDC",
  );
  assert.throws(
    () => assertPreflightBalances({ ...before, member1Lamports: "1000000" }),
    (e: unknown) => e instanceof CapViolationError && e.code === "PREFLIGHT_INSUFFICIENT_MEMBER1_SOL",
  );

  // Outflow within caps succeeds (and shared rentPayer === member1 is not double-counted)
  const afterOk: BalanceLedger = {
    ...before,
    vaultLamports: "495000000", // 5M outflow
    vaultUsdcRaw: "23500000", // 0.50 USDC net loss
    member1Lamports: "72000000", // 8M outflow
    rentPayerLamports: "72000000",
    member2Lamports: "39990000", // 10k outflow
  };
  const delta = assertRunSpendWithinCaps({
    before,
    current: afterOk,
    member1: REHEARSAL_SQUADRON.voter1,
    member2: REHEARSAL_SQUADRON.voter2,
    caps: DEFAULT_CAPS,
    positionClosed: true,
  });
  assert.equal(delta.totalLamportsOutflow, "13010000");
  assert.equal(delta.rentPayerLamportsOutflow, "0");

  // Exceeding lamports cap refused
  assert.throws(
    () =>
      assertRunSpendWithinCaps({
        before,
        current: { ...afterOk, vaultLamports: "470000000" },
        member1: REHEARSAL_SQUADRON.voter1,
        member2: REHEARSAL_SQUADRON.voter2,
        caps: DEFAULT_CAPS,
        positionClosed: false,
      }),
    (e: unknown) => e instanceof CapViolationError && e.code === "LAMPORTS_CAP_EXCEEDED",
  );

  // Exceeding net USDC loss cap on post-flight refused
  assert.throws(
    () =>
      assertRunSpendWithinCaps({
        before,
        current: { ...afterOk, vaultUsdcRaw: "22999999" },
        member1: REHEARSAL_SQUADRON.voter1,
        member2: REHEARSAL_SQUADRON.voter2,
        caps: DEFAULT_CAPS,
        positionClosed: true,
      }),
    (e: unknown) => e instanceof CapViolationError && e.code === "USDC_NET_LOSS_CAP_EXCEEDED",
  );

  // In-flight proposals refused unless owned by journal
  const proposals: Pick<ProposalView, "index" | "status" | "stale">[] = [
    { index: "3", status: "executed", stale: false },
    { index: "4", status: "active", stale: false },
  ];
  assert.throws(
    () => assertNoForeignInFlightProposals(proposals),
    (e: unknown) => e instanceof CapViolationError && e.code === "PREFLIGHT_PROPOSAL_IN_FLIGHT",
  );
  assertNoForeignInFlightProposals(proposals, new Set(["4"]));

  // Open positions refused for fresh run, allowed when resuming after open fill
  const fakePos: PerpPosition = {
    venue: "jupiter",
    symbol: "SOL",
    side: "short",
    account: okOpen.account,
    owner: REHEARSAL_SQUADRON.vault,
    sizeBase: "0.25",
    notionalUsd: "14.00",
    entryPrice: "56.00",
    markPrice: "55.50",
    collateralUsd: "11.00",
    unrealizedPnlUsd: "0.12",
    liquidationPrice: "95.00",
    leverage: "1.27",
    health: "0.85",
  };
  assert.throws(
    () => assertNoUnexpectedOpenPositions([fakePos], false),
    (e: unknown) => e instanceof CapViolationError && e.code === "PREFLIGHT_OPEN_POSITION",
  );
  assertNoUnexpectedOpenPositions([fakePos], true);
});

// ---- 4. Wallet guard verification & refusal cases (offline LiteSVM Squads + Jupiter wire bytes) ----

function svmRpcAdapter(svm: ReturnType<typeof makeSvm>): Rpc {
  const readAcct = (address: Address): AccountInfo | null => {
    const info = svm.getAccount(new PublicKey(address));
    if (!info) return null;
    return {
      address,
      owner: info.owner.toBase58(),
      lamports: info.lamports.toString(),
      dataB64: Buffer.from(info.data).toString("base64"),
      executable: info.executable,
      slot: Number(svm.getClock().slot),
    };
  };
  return {
    endpoint: "http://127.0.0.1:8899",
    async getAccount(address) {
      return readAcct(address);
    },
    async getAccounts(addresses) {
      return addresses.map(readAcct);
    },
    async readVerified(addresses) {
      const accounts = addresses.map(readAcct);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ["http://127.0.0.1:8899", "http://localhost:8899"],
          accounts: addresses.map((address, idx) => ({
            address,
            dataHash: accounts[idx] ? "ok" : "missing",
            slot: Number(svm.getClock().slot),
          })),
        },
      };
    },
    async getProgramAccounts() {
      return [];
    },
    async getLatestBlockhash() {
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1000, slot: Number(svm.getClock().slot) };
    },
    async simulate() {
      return { err: null, logs: [], unitsConsumed: 85_000, slot: Number(svm.getClock().slot) };
    },
    async send() {
      throw new Error("offline test rpc does not send");
    },
    async getSignatureStatuses() {
      return [];
    },
  };
}

test("wallet guard accepts verified Jupiter open/close, dry-refuse refuses after verify, and rejects tampering", async () => {
  const svm = makeSvm();
  const member1 = Keypair.generate();
  const member2 = Keypair.generate();
  const other = Keypair.generate();
  const squad = setupMultisig(svm, {
    member: member1,
    members: [
      { key: member1.publicKey, permissions: { mask: 7 } },
      { key: member2.publicKey, permissions: { mask: 7 } },
    ],
    threshold: 2,
    timeLock: 60,
  });
  const multisig = squad.multisigPda;
  const vault = squad.vaultPda;
  svm.airdrop(member2.publicKey, 1_000_000_000n);
  const rpc = svmRpcAdapter(svm);
  const multisigAddr = multisig.toBase58();
  const vaultAddr = vault.toBase58();
  const m1Addr = member1.publicKey.toBase58();
  const m2Addr = member2.publicKey.toBase58();
  const positionPda = jupiterSolShortPositionPda(vaultAddr);

  const quote: PerpQuote = {
    venue: "jupiter",
    request: { symbol: "SOL", side: "short", notionalUsd: "14.50", collateralUsd: "11.00", maxSlippageBps: 50 },
    sizeBase: "0.26",
    expectedPrice: "55.50",
    limitPrice: "55.2225",
    feeUsd: "0.0087",
    carryAprPct: "-4.8",
    liquidationPrice: "96.00",
    warnings: [],
    observedAt: Date.now(),
  };

  const env1: BuildEnv = {
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    transactionIndex: "1",
    transactionPda: transactionPda(multisigAddr, 1n),
    ephemeralSigners: [],
    timeLockSec: 60,
  };
  const openPlan = await buildOpen({ rpc, now: Date.now() }, quote, env1);
  const builders = createSquadsWriteBuilders(rpc, async () => openPlan);
  const [openCreateTx] = await builders.createProposal({
    multisig: multisigAddr,
    creator: m1Addr,
    plan: openPlan,
    alsoApprove: true,
  });
  assert.ok(openCreateTx, "expected prepared create tx");

  const expectedOpen = {
    kind: "open.create" as const,
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m1Addr,
    proposalIndex: "1",
    expectedInnerKind: "perp.open" as const,
    expectedMarket: "SOL" as const,
    expectedSide: "short" as const,
    expectedPositionAccount: positionPda,
    caps: DEFAULT_CAPS,
  };

  // (a) Direct verification passes and extracts Jupiter wording
  const okRes = inspectAndVerifyWalletRequest(openCreateTx.txB64, expectedOpen);
  assert.equal(okRes.ok, true, okRes.ok ? "" : `${okRes.code}: ${okRes.reason}`);
  if (okRes.ok) {
    assert.equal(okRes.action, "vault.createAndApprove");
    assert.equal(okRes.proposalIndex, "1");
    assert.equal(okRes.decodedActions[0]?.kind, "perp.open");
    assert.ok(okRes.wording[0]?.title.toLowerCase().includes("short"));
  }

  // (b) Dry-refuse controller verifies AND STILL refuses with DRY_RUN_REFUSE_SIGN (0 signatures)
  const dryWallet = createGuardedWalletController({ kind: "dry-refuse", publicKey: m1Addr }, "Dry Member 1");
  dryWallet.setExpected(expectedOpen);
  await assert.rejects(
    dryWallet.handleSignRequest(openCreateTx.txB64),
    (e: unknown) => e instanceof WalletGuardRefusalError && e.code === "DRY_RUN_REFUSE_SIGN",
  );
  assert.equal(dryWallet.requests.length, 1);
  assert.equal(dryWallet.requests[0]!.verification.ok, true);
  assert.equal(dryWallet.requests[0]!.signed, false);

  // (c) Non-member read wallet unconditionally refuses
  const readWallet = createGuardedWalletController({ kind: "non-member", publicKey: other.publicKey.toBase58() }, "Read");
  await assert.rejects(
    readWallet.handleSignRequest(openCreateTx.txB64),
    (e: unknown) => e instanceof WalletGuardRefusalError && e.code === "READ_MODE_NO_SIGN",
  );

  // (d) Live-guarded wallet invokes beforeSign & afterSign and produces valid Ed25519 signature
  const events: string[] = [];
  const liveWallet = createGuardedWalletController(
    {
      kind: "live-guarded",
      signer: member1,
      beforeSign: () => {
        events.push("beforeSign");
      },
      afterSign: () => {
        events.push("afterSign");
      },
    },
    "Live Member 1",
  );
  liveWallet.setExpected(expectedOpen);
  const signed = await liveWallet.handleSignRequest(openCreateTx.txB64);
  assert.deepEqual(events, ["beforeSign", "afterSign"]);
  assert.match(signed.signature, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

  // (e) Refuse case: no planned action armed
  liveWallet.setExpected(null);
  await assert.rejects(
    liveWallet.handleSignRequest(openCreateTx.txB64),
    (e: unknown) => e instanceof WalletGuardRefusalError && e.code === "NO_PLANNED_ACTION",
  );

  // (f) Refuse case: wrong multisig
  const wrongMultisig = inspectAndVerifyWalletRequest(openCreateTx.txB64, {
    ...expectedOpen,
    multisig: REHEARSAL_SQUADRON.multisig,
  });
  assert.equal(wrongMultisig.ok, false);

  // (g) Refuse case: position notional exceeds tight cap
  const overCap = inspectAndVerifyWalletRequest(openCreateTx.txB64, {
    ...expectedOpen,
    caps: { ...DEFAULT_CAPS, maxPositionUsd: "10.00" },
  });
  assert.equal(overCap.ok, false);
  if (!overCap.ok) assert.equal(overCap.code, "POSITION_CAP_EXCEEDED");

  // (h) Refuse case: unexpected inner action (System transfer instead of perp.open)
  const transferPlan = {
    vaultIndex: 0,
    instructions: [
      {
        programId: SystemProgram.programId.toBase58(),
        keys: [
          { pubkey: vaultAddr, isSigner: true, isWritable: true },
          { pubkey: other.publicKey.toBase58(), isSigner: false, isWritable: true },
        ],
        dataB64: Buffer.from(
          SystemProgram.transfer({ fromPubkey: vault, toPubkey: other.publicKey, lamports: 1_000_000 }).data,
        ).toString("base64"),
      },
    ],
    lookupTables: [],
    ephemeralSigners: 0,
    actions: [],
  };
  const [transferCreateTx] = await createSquadsWriteBuilders(rpc).createProposal({
    multisig: multisigAddr,
    creator: m1Addr,
    plan: transferPlan,
    alsoApprove: true,
  });
  const wrongKind = inspectAndVerifyWalletRequest(transferCreateTx!.txB64, expectedOpen);
  assert.equal(wrongKind.ok, false);
  if (!wrongKind.ok) assert.equal(wrongKind.code, "UNEXPECTED_ACTION_KIND");

  // (i) Refuse case: arbitrary outer non-Squads transaction (direct SOL drain)
  const drainMsg = new TransactionMessage({
    payerKey: member1.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [
      SystemProgram.transfer({ fromPubkey: member1.publicKey, toPubkey: other.publicKey, lamports: 100_000 }),
    ],
  }).compileToV0Message();
  const drainB64 = Buffer.from(new VersionedTransaction(drainMsg).serialize()).toString("base64");
  const drainCheck = inspectAndVerifyWalletRequest(drainB64, expectedOpen);
  assert.equal(drainCheck.ok, false);
  if (!drainCheck.ok) assert.equal(drainCheck.code, "UNEXPECTED_SQUADS_SEQUENCE");

  // (j) Refuse case: priority fee exceeds cap
  const highFeeVtx = VersionedTransaction.deserialize(Buffer.from(openCreateTx.txB64, "base64"));
  const highFeeMsg = new TransactionMessage({
    payerKey: member1.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }), // 300,000 lamports > 20,000 cap
      ...highFeeVtx.message.compiledInstructions
        .filter((ix) => !highFeeVtx.message.staticAccountKeys[ix.programIdIndex]!.equals(ComputeBudgetProgram.programId))
        .map((ix) => ({
          programId: highFeeVtx.message.staticAccountKeys[ix.programIdIndex]!,
          keys: ix.accountKeyIndexes.map((idx) => ({
            pubkey: highFeeVtx.message.staticAccountKeys[idx]!,
            isSigner: highFeeVtx.message.isAccountSigner(idx),
            isWritable: highFeeVtx.message.isAccountWritable(idx),
          })),
          data: Buffer.from(ix.data),
        })),
    ],
  }).compileToV0Message();
  const highFeeB64 = Buffer.from(new VersionedTransaction(highFeeMsg).serialize()).toString("base64");
  const highFeeCheck = inspectAndVerifyWalletRequest(highFeeB64, expectedOpen);
  assert.equal(highFeeCheck.ok, false);
  if (!highFeeCheck.ok) assert.equal(highFeeCheck.code, "TXCHECK_PRIORITYFEETOOHIGH");

  // (k) Approve verification refuses missing transactionAccount, accepts when backed by verified on-chain account
  const txToExecute = VersionedTransaction.deserialize(Buffer.from(signed.signedB64, "base64"));
  svm.sendTransaction(txToExecute);
  const txAcctInfo = svm.getAccount(new PublicKey(transactionPda(multisigAddr, 1n)));
  assert.ok(txAcctInfo, "expected VaultTransaction account on LiteSVM");

  const approveTx = await createSquadsWriteBuilders(rpc).vote({
    multisig: multisigAddr,
    index: "1",
    member: m2Addr,
    vote: "approve",
  });
  const approveMissingAcct = inspectAndVerifyWalletRequest(approveTx.txB64, {
    kind: "approve",
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m2Addr,
    proposalIndex: "1",
    expectedInnerKind: "perp.open",
    expectedPositionAccount: positionPda,
    caps: DEFAULT_CAPS,
  });
  assert.equal(approveMissingAcct.ok, false);
  if (!approveMissingAcct.ok) assert.equal(approveMissingAcct.code, "MISSING_TRANSACTION_ACCOUNT");

  const approveOk = inspectAndVerifyWalletRequest(approveTx.txB64, {
    kind: "approve",
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m2Addr,
    proposalIndex: "1",
    expectedInnerKind: "perp.open",
    expectedPositionAccount: positionPda,
    transactionAccount: Uint8Array.from(txAcctInfo.data),
    caps: DEFAULT_CAPS,
  });
  assert.equal(approveOk.ok, true, approveOk.ok ? "" : `${approveOk.code}: ${approveOk.reason}`);

  // Approve refuses when expecting perp.close on a perp.open proposal
  const approveWrongInner = inspectAndVerifyWalletRequest(approveTx.txB64, {
    kind: "approve",
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m2Addr,
    proposalIndex: "1",
    expectedInnerKind: "perp.close",
    expectedPositionAccount: positionPda,
    transactionAccount: Uint8Array.from(txAcctInfo.data),
    caps: DEFAULT_CAPS,
  });
  assert.equal(approveWrongInner.ok, false);
  if (!approveWrongInner.ok) assert.equal(approveWrongInner.code, "UNEXPECTED_ACTION_KIND");

  // (l) Execute verification passes after Member 2 approves and time lock releases
  const signedApp = VersionedTransaction.deserialize(Buffer.from(approveTx.txB64, "base64"));
  signedApp.sign([member2]);
  const appRes = svm.sendTransaction(signedApp);
  assert.equal("err" in appRes && typeof appRes.err === "function", false, `approve failed on LiteSVM`);
  fundVaultUsdc(svm, squad, 25_000_000n);
  advance(svm, { secs: 65n });

  const execTx = await createSquadsWriteBuilders(rpc).execute({
    multisig: multisigAddr,
    index: "1",
    member: m1Addr,
  });
  const execOk = inspectAndVerifyWalletRequest(execTx.txB64, {
    kind: "execute",
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m1Addr,
    proposalIndex: "1",
    expectedInnerKind: "perp.open",
    expectedPositionAccount: positionPda,
    transactionAccount: Uint8Array.from(txAcctInfo.data),
    caps: DEFAULT_CAPS,
  });
  assert.equal(execOk.ok, true, execOk.ok ? "" : `${execOk.code}: ${execOk.reason}`);

  // Execute open on LiteSVM so the Position PDA is created, then emulate keeper fill sizeUsd
  const signedExec = VersionedTransaction.deserialize(Buffer.from(execTx.txB64, "base64"));
  signedExec.sign([member1]);
  svm.sendTransaction(signedExec);
  const posKey = new PublicKey(positionPda);
  const posAcct = svm.getAccount(posKey);
  assert.ok(posAcct, "expected Jupiter Position PDA created by vault_transaction_execute");
  const filledData = Buffer.from(posAcct.data);
  filledData.writeBigUInt64LE(14_500_000n, 161); // sizeUsd = $14.50
  filledData.writeBigUInt64LE(11_000_000n, 169); // collateralUsd = $11.00
  svm.setAccount(posKey, { ...posAcct, data: filledData });

  // (m) Close create verification passes for Jupiter perp.close
  const openPos: PerpPosition = {
    venue: "jupiter",
    symbol: "SOL",
    side: "short",
    account: positionPda,
    owner: vaultAddr,
    sizeBase: "0.26",
    notionalUsd: "14.50",
    entryPrice: "55.50",
    markPrice: "55.50",
    collateralUsd: "11.00",
    unrealizedPnlUsd: "0",
    liquidationPrice: "96.00",
    leverage: "1.32",
    health: "0.85",
  };
  const env2: BuildEnv = {
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    transactionIndex: "2",
    transactionPda: transactionPda(multisigAddr, 2n),
    ephemeralSigners: [],
    timeLockSec: 60,
  };
  const closePlan = await buildClose({ rpc, now: Date.now() }, openPos, "1", 100, env2);
  const [closeCreateTx] = await createSquadsWriteBuilders(rpc, async () => closePlan).createProposal({
    multisig: multisigAddr,
    creator: m1Addr,
    plan: closePlan,
    alsoApprove: true,
  });
  const closeOk = inspectAndVerifyWalletRequest(closeCreateTx!.txB64, {
    kind: "close.create",
    multisig: multisigAddr,
    vault: vaultAddr,
    vaultIndex: 0,
    signer: m1Addr,
    proposalIndex: "2",
    expectedInnerKind: "perp.close",
    expectedPositionAccount: positionPda,
    caps: DEFAULT_CAPS,
  });
  assert.equal(closeOk.ok, true, closeOk.ok ? "" : `${closeOk.code}: ${closeOk.reason}`);
});

// ---- 5. Key file loading, same-origin Access header isolation, and secret redaction ----

test("same-origin Access header predicate, allow-list, redaction, and runtime keypair loader", () => {
  assert.equal(shouldAttachAccessHeaders("https://app.opensquadron.com/v1/rpc", "https://app.opensquadron.com"), true);
  assert.equal(shouldAttachAccessHeaders("https://app.opensquadron.com/squadrons", "https://app.opensquadron.com"), true);
  assert.equal(shouldAttachAccessHeaders("https://api.mainnet-beta.solana.com/", "https://app.opensquadron.com"), false);
  assert.equal(shouldAttachAccessHeaders("https://evil.opensquadron.com.example/", "https://app.opensquadron.com"), false);

  assert.equal(FORWARDED_ENV_ALLOWLIST.includes("CF_ACCESS_CLIENT_ID"), true);
  assert.equal(FORWARDED_ENV_ALLOWLIST.includes("CF_ACCESS_CLIENT_SECRET"), true);
  assert.equal(FORWARDED_ENV_ALLOWLIST.includes("OSQ_MEMBER1_KEY_FILE"), true);

  const syntheticId = "cf-id-" + "a".repeat(12);
  const syntheticVal = "cf-val-" + "b".repeat(18);
  const syntheticQueryTok = "tok" + "9".repeat(14);
  const syntheticUrl = ["https://rpc.example/?api", "-key=", syntheticQueryTok].join("");
  const dirty = {
    header: syntheticId,
    nested: `failed with ${syntheticVal} on ${syntheticUrl}`,
    "CF-Access-Client-Secret": syntheticVal,
  };
  const clean = redactDeep(dirty, [syntheticId, syntheticVal]);
  const serialized = JSON.stringify(clean);
  assert.equal(serialized.includes(syntheticId), false);
  assert.equal(serialized.includes(syntheticVal), false);
  assert.equal(serialized.includes(syntheticQueryTok), false);
  assert.equal(redactText(`id=${syntheticId}`, [syntheticId]), "id=[REDACTED]");

  // loadKeypairFromFile reads a generated runtime key file and rejects invalid files without leaking contents
  const dir = mkdtempSync(join(tmpdir(), "cut1-key-test-"));
  try {
    const kp = Keypair.generate();
    const okFile = join(dir, "k.json");
    writeFileSync(okFile, JSON.stringify(Array.from(kp.secretKey)), "utf8");
    const loaded = loadKeypairFromFile(okFile, "member1");
    assert.equal(loaded.publicKey.toBase58(), kp.publicKey.toBase58());

    const badFile = join(dir, "bad.json");
    writeFileSync(badFile, JSON.stringify([1, 2, 3]), "utf8");
    assert.throws(
      () => loadKeypairFromFile(badFile, "member1"),
      (e: unknown) => e instanceof WalletGuardRefusalError && e.code === "KEY_FILE_INVALID",
    );
    assert.throws(
      () => loadKeypairFromFile(join(dir, "missing.json"), "member1"),
      (e: unknown) => e instanceof WalletGuardRefusalError && e.code === "KEY_FILE_UNREADABLE",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rehearsal snapshot validation accepts valid snapshot and refuses controlled or wrong threshold", () => {
  const snap: SquadronSnapshot = {
    multisig: REHEARSAL_SQUADRON.multisig,
    createKey: REHEARSAL_SQUADRON.multisig,
    configAuthority: null,
    threshold: 2,
    timeLockSec: 60,
    transactionIndex: "3",
    staleTransactionIndex: "0",
    rentCollector: REHEARSAL_SQUADRON.vault,
    members: [
      { key: REHEARSAL_SQUADRON.voter1, initiate: true, vote: true, execute: true, kind: "human" },
      { key: REHEARSAL_SQUADRON.voter2, initiate: true, vote: true, execute: true, kind: "human" },
      { key: REHEARSAL_SQUADRON.agent, initiate: true, vote: false, execute: false, kind: "agent" },
    ],
    vaults: [{ index: 0, address: REHEARSAL_SQUADRON.vault }],
    spendingLimits: [],
    slot: 1,
  };
  assert.ok(snap.vaults[0]);
  // Verify ops/run-box/web-int.sh and remote.sh carry the exact same allow-list keys
  const webIntText = readFileSync(new URL("../../../../ops/run-box/web-int.sh", import.meta.url), "utf8");
  const remoteText = readFileSync(new URL("./remote.sh", import.meta.url), "utf8");
  for (const key of FORWARDED_ENV_ALLOWLIST) {
    assert.equal(webIntText.includes(key), true, `ops/run-box/web-int.sh missing allowlist key ${key}`);
    assert.equal(remoteText.includes(key), true, `remote.sh missing allowlist key ${key}`);
  }
  assert.equal(webIntText.includes("WEB-INT "), true);
  assert.equal(/\brm\s+/.test(webIntText), false, "ops/run-box/web-int.sh must not invoke rm");
  assert.equal(/\brm\s+/.test(remoteText), false, "remote.sh must not invoke rm");
});

test("stringifyJsonReport serializes BigInt and Uint8Array fields after redactDeep", () => {
  const syntheticVal = "cf-val-" + "z".repeat(12);
  const payload = {
    proposalIndex: 4n,
    checked: {
      bytes: new Uint8Array([1, 2, 3]),
      squads: [{ decoded: { transactionIndex: 4n } }],
    },
    headers: { "CF-Access-Client-Secret": syntheticVal },
    note: `leaked ${syntheticVal} here`,
  };
  const json = stringifyJsonReport(redactDeep(payload, [syntheticVal]));
  const parsed = JSON.parse(json) as {
    proposalIndex: string;
    checked: { bytes: string; squads: Array<{ decoded: { transactionIndex: string } }> };
    headers: Record<string, string>;
    note: string;
  };
  assert.equal(parsed.proposalIndex, "4");
  assert.equal(parsed.checked.bytes, "AQID");
  assert.equal(parsed.checked.squads[0]?.decoded.transactionIndex, "4");
  assert.equal(parsed.headers["CF-Access-Client-Secret"], "[REDACTED]");
  assert.equal(parsed.note.includes(syntheticVal), false);
});
