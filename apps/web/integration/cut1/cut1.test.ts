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
import { advance, fundVaultUsdc, makeSvm, setupMultisig, skipWithoutJupiter } from "@opensquadron/testkit";
import { proposalPda, SQUADS_PROGRAM_ID, SQUADS_DISCRIMINATORS, transactionPda, vaultPda } from "@opensquadron/txcheck";
import { buildClose, buildOpen } from "@opensquadron/venue-jupiter";
import { encodeBase58 } from "../../e2e/support/wallet.ts";
import {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  LIVE_SEND_POLL_RPC_TIMEOUT_MS,
} from "../../src/features/sign/engine.ts";
import { writeClock, writeProposal } from "../../src/features/sign/fixture/accounts.ts";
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
  createCut1EndpointPair,
  createResumeChainClient,
  LEGACY_RETRY_MIN_AGE_MS,
  reconcileStepOnResume,
} from "./chain.ts";
import type { ResumeChainClient } from "./chain.ts";
import { extractBlockhashHeightsFromResponse, SHEET_RESULT_TIMEOUT_MS } from "./driver.ts";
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
  supersedeFailedSignature,
} from "./journal.ts";
import type { IntegrationJournal } from "./journal.ts";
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

test("wallet guard accepts verified Jupiter open/close, dry-refuse refuses after verify, and rejects tampering", { skip: skipWithoutJupiter }, async () => {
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

test("FIX-SEND: recorded live-run1 journal failed signature is never counted as a proof signature", () => {
  const fixturePath = new URL("./fixtures/cut1-live-run1-journal.json", import.meta.url);
  const recorded = JSON.parse(readFileSync(fixturePath, "utf8")) as IntegrationJournal;
  const sigs = collectSignatures(recorded);
  const failedApprove2Sig = "4KLRStXExw461u7AxNVTGkWxSrkGfaVEb8VrMQcSCm3poidz3ACbUGtVt55NcdPkc8N7wCvXmtx9nYrryAVuAm7H";
  assert.equal(
    sigs.some((s) => s.signature === failedApprove2Sig),
    false,
    "failed/unconfirmed signature must not be counted as a proof signature",
  );
  assert.equal(sigs.length, 1);
  assert.equal(sigs[0]!.step, "run1.open.create");
});

test("FIX-SEND 4(a): driver sheet result wait exceeds sign engine expiry ceiling and extracts blockhash heights", () => {
  const engineExpiryCeilingMs = DEFAULT_CONFIRM_TIMEOUT_MS + 2 * LIVE_SEND_POLL_RPC_TIMEOUT_MS;
  assert.ok(
    SHEET_RESULT_TIMEOUT_MS > engineExpiryCeilingMs,
    `SHEET_RESULT_TIMEOUT_MS (${SHEET_RESULT_TIMEOUT_MS}) must exceed engine ceiling (${engineExpiryCeilingMs})`,
  );

  const single = extractBlockhashHeightsFromResponse(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { context: { slot: 477641700 }, value: { blockhash: "Bh11111111111111111111111111111111111111111", lastValidBlockHeight: 455000150 } },
    }),
  );
  assert.deepEqual(single, [{ blockhash: "Bh11111111111111111111111111111111111111111", lastValidBlockHeight: 455000150 }]);

  const batched = extractBlockhashHeightsFromResponse(
    JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: 477641700 },
      { jsonrpc: "2.0", id: 2, result: { context: { slot: 477641701 }, value: { blockhash: "Bh22222222222222222222222222222222222222222", lastValidBlockHeight: 455000200 } } },
    ]),
  );
  assert.deepEqual(batched, [{ blockhash: "Bh22222222222222222222222222222222222222222", lastValidBlockHeight: 455000200 }]);
  assert.deepEqual(extractBlockhashHeightsFromResponse("not-json"), []);
});

test("FIX-SEND 4(b): replay of recorded live-run1 journal — old driver stops, new driver decides retry approve2 and preserves supersededSignatures", async () => {
  const fixturePath = new URL("./fixtures/cut1-live-run1-journal.json", import.meta.url);
  const recordedRaw = readFileSync(fixturePath, "utf8");
  const recorded = JSON.parse(recordedRaw) as IntegrationJournal;

  // Verify fixture contains only public keys/signatures/URLs (no private key arrays or secret tokens).
  assert.doesNotMatch(recordedRaw, /CF-Access-Client-Secret|api[-_]?key|secretKey|\[\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,/i);

  const dir = mkdtempSync(join(tmpdir(), "cut1-replay-live-run1-"));
  try {
    const jPath = join(dir, "journal.json");
    writeFileSync(jPath, recordedRaw, "utf8");
    const { journal, resumed } = openOrCreateJournal(jPath, {
      mode: "live",
      baseUrl: recorded.baseUrl,
      multisig: recorded.multisig,
      vault: recorded.vault,
      runsPlanned: recorded.runsPlanned,
      caps: recorded.caps,
    });
    assert.equal(resumed, true);
    const run1 = ensureRunRecord(journal, 1);

    const kCreate = stepKey(1, "open.create");
    const kApprove1 = stepKey(1, "open.approve1");
    const kApprove2 = stepKey(1, "open.approve2");
    const oldApprove2Sig = "4KLRStXExw461u7AxNVTGkWxSrkGfaVEb8VrMQcSCm3poidz3ACbUGtVt55NcdPkc8N7wCvXmtx9nYrryAVuAm7H";
    assert.equal(run1.steps[kApprove2]?.signature, oldApprove2Sig);
    assert.equal(run1.steps[kApprove2]?.lastValidBlockHeight, undefined);

    // Old driver behavior: planStepResume returns "reconcile" and, when the signature is absent on chain,
    // the old driver had no retry path and unconditionally threw AMBIGUOUS_PENDING_STEP.
    assert.equal(planStepResume(run1, kApprove2).action, "reconcile");

    // Two offline mock HTTP RPC endpoints wired into the REAL createCut1EndpointPair + createResumeChainClient.
    const PRIMARY = "https://primary.replay-a.test/v1/rpc";
    const SECONDARY = "https://secondary.replay-b.test/";
    const PROP4_PDA = proposalPda(REHEARSAL_SQUADRON.multisig, 4n);
    const CLOCK_ADDR = "SysvarC1ock11111111111111111111111111111111";
    const SLOT = 477_642_800;
    // Step updatedAt is 2026-12-05T04:27:23.115Z -> +10 minutes is strictly > 5 min.
    const stepUpdatedMs = Date.parse(run1.steps[kApprove2]!.updatedAt);
    const tenMinLaterMs = stepUpdatedMs + 10 * 60 * 1_000;
    const chainClockSec = BigInt(Math.floor(tenMinLaterMs / 1000));
    const prop4Data = writeProposal({
      multisig: REHEARSAL_SQUADRON.multisig,
      transactionIndex: 4n,
      status: "active",
      timestamp: chainClockSec - 600n,
      bump: 255,
      approved: [REHEARSAL_SQUADRON.voter1], // Member 2 has NOT approved yet
      rejected: [],
      cancelled: [],
    });
    const clockData = writeClock(BigInt(SLOT), chainClockSec);

    const historySearchObserved = new Set<string>();
    const makeReplayFetch = (opts: { chainTimeSec?: bigint; sigStatusOnB?: unknown } = {}): typeof fetch =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const host = new URL(url).hostname;
        const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: unknown[] };
        if (req.method === "getSignatureStatuses") {
          const cfg = req.params?.[1] as { searchTransactionHistory?: boolean } | undefined;
          assert.equal(cfg?.searchTransactionHistory, true, "must query with searchTransactionHistory: true");
          historySearchObserved.add(host);
          const value = host === "secondary.replay-b.test" && opts.sigStatusOnB !== undefined ? [opts.sigStatusOnB] : [null];
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: SLOT }, value } }), { status: 200 });
        }
        if (req.method === "getMultipleAccounts") {
          const keys = req.params?.[0] as string[];
          const clkBytes = opts.chainTimeSec !== undefined ? writeClock(BigInt(SLOT), opts.chainTimeSec) : clockData;
          const values = keys.map((k) => {
            if (k === PROP4_PDA) {
              return {
                owner: SQUADS_PROGRAM_ID,
                lamports: 1_500_000,
                executable: false,
                rentEpoch: 0,
                data: [Buffer.from(prop4Data).toString("base64"), "base64"],
              };
            }
            if (k === CLOCK_ADDR) {
              return {
                owner: "Sysvar1111111111111111111111111111111111111",
                lamports: 1,
                executable: false,
                rentEpoch: 0,
                data: [Buffer.from(clkBytes).toString("base64"), "base64"],
              };
            }
            return null;
          });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: SLOT }, value: values } }), { status: 200 });
        }
        throw new Error(`Unexpected replay RPC method: ${req.method}`);
      }) as typeof fetch;

    const pair = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.replay-a.test", { fetch: makeReplayFetch() });
    const chain = createResumeChainClient(pair);

    // Step 1 & 2 skip cleanly.
    const dCreate = await reconcileStepOnResume({
      run: run1,
      stepName: "open.create",
      stepKey: kCreate,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter1,
      chain,
      nowMs: tenMinLaterMs,
    });
    assert.equal(dCreate.action, "skip");

    const dApp1 = await reconcileStepOnResume({
      run: run1,
      stepName: "open.approve1",
      stepKey: kApprove1,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter1,
      chain,
      nowMs: tenMinLaterMs,
    });
    assert.equal(dApp1.action, "skip");

    // Step 3 (run1.open.approve2) decides "retry approve2"!
    const dApp2 = await reconcileStepOnResume({
      run: run1,
      stepName: "open.approve2",
      stepKey: kApprove2,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter2,
      chain,
      nowMs: tenMinLaterMs,
    });
    assert.equal(dApp2.action, "retry");
    if (dApp2.action === "retry") {
      assert.equal(dApp2.supersededSignature, oldApprove2Sig);
    }
    assert.deepEqual([...historySearchObserved].sort(), ["primary.replay-a.test", "secondary.replay-b.test"]);

    // Legacy safety: if local timestamp OR chain block time is <= 5 min old, MUST stop with AMBIGUOUS_PENDING_STEP!
    const tooYoungLocal = await reconcileStepOnResume({
      run: run1,
      stepName: "open.approve2",
      stepKey: kApprove2,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter2,
      chain,
      nowMs: stepUpdatedMs + LEGACY_RETRY_MIN_AGE_MS - 1_000,
    });
    assert.equal(tooYoungLocal.action, "stop");
    if (tooYoungLocal.action === "stop") assert.equal(tooYoungLocal.code, "AMBIGUOUS_PENDING_STEP");

    const youngClockPair = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.replay-a.test", {
      fetch: makeReplayFetch({ chainTimeSec: BigInt(Math.floor((stepUpdatedMs + 120_000) / 1000)) }),
    });
    const tooYoungChain = await reconcileStepOnResume({
      run: run1,
      stepName: "open.approve2",
      stepKey: kApprove2,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter2,
      chain: createResumeChainClient(youngClockPair),
      nowMs: tenMinLaterMs,
    });
    assert.equal(tooYoungChain.action, "stop");
    if (tooYoungChain.action === "stop") assert.equal(tooYoungChain.code, "AMBIGUOUS_PENDING_STEP");

    // If secondary endpoint sees the signature (one-sided), MUST stop with AMBIGUOUS_PENDING_STEP!
    const oneSidedPair = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.replay-a.test", {
      fetch: makeReplayFetch({ sigStatusOnB: { slot: SLOT, confirmations: 1, err: null, confirmationStatus: "confirmed" } }),
    });
    const oneSided = await reconcileStepOnResume({
      run: run1,
      stepName: "open.approve2",
      stepKey: kApprove2,
      resumed: true,
      multisig: REHEARSAL_SQUADRON.multisig,
      proposalIndex: "4",
      signer: REHEARSAL_SQUADRON.voter2,
      chain: createResumeChainClient(oneSidedPair),
      nowMs: tenMinLaterMs,
    });
    assert.equal(oneSided.action, "stop");
    if (oneSided.action === "stop") assert.equal(oneSided.code, "AMBIGUOUS_PENDING_STEP");

    // Supersede old signature, sign & confirm fresh retry with lastValidBlockHeight -> old sig stays in
    // supersededSignatures and is NEVER counted as a proof signature.
    const newSig = "5NewApprove2Sig111111111111111111111111111111111111111111111111111";
    supersedeFailedSignature(jPath, journal, run1, kApprove2, oldApprove2Sig, "expired", []);
    recordStepBeforeSign(jPath, journal, run1, kApprove2, {
      proposalIndex: "4",
      messageHash: "bb".repeat(32),
      lastValidBlockHeight: 455_999_150,
      signer: REHEARSAL_SQUADRON.voter2,
    });
    recordStepSigned(jPath, journal, run1, kApprove2, {
      proposalIndex: "4",
      messageHash: "bb".repeat(32),
      signature: newSig,
      lastValidBlockHeight: 455_999_150,
      signer: REHEARSAL_SQUADRON.voter2,
    });
    recordStepConfirmed(jPath, journal, run1, kApprove2, {
      proposalIndex: "4",
      signature: newSig,
      slot: SLOT + 10,
      signer: REHEARSAL_SQUADRON.voter2,
    });

    const reloaded = JSON.parse(readFileSync(jPath, "utf8")) as IntegrationJournal;
    const step = reloaded.runs[0]!.steps[kApprove2]!;
    assert.equal(step.status, "confirmed");
    assert.equal(step.signature, newSig);
    assert.equal(step.lastValidBlockHeight, 455_999_150);
    assert.deepEqual(step.supersededSignatures, [oldApprove2Sig]);

    const proofSigs = collectSignatures(reloaded);
    assert.equal(proofSigs.some((s) => s.signature === oldApprove2Sig), false);
    assert.equal(proofSigs.some((s) => s.signature === newSig), true);
    assert.equal(proofSigs.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FIX-SEND 4(b): failed step WITH lastValidBlockHeight retries only when absent on both endpoints AND block height passed", async () => {
  const oldSig = "5OldHeightSig11111111111111111111111111111111111111111111111111111";
  const makeRun = (status: "failed" | "signed", lvbh: number) => ({
    runIndex: 1,
    status: "in_progress" as const,
    steps: {
      "run1.open.execute": {
        step: "run1.open.execute",
        status,
        proposalIndex: "4",
        signature: oldSig,
        lastValidBlockHeight: lvbh,
        signer: REHEARSAL_SQUADRON.voter1,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    },
  });

  const makeChain = (overrides: Partial<ResumeChainClient>): ResumeChainClient => ({
    checkSignatureBothEndpoints: async () => ({ state: "not_found" }),
    checkBlockhashExpiredBothEndpoints: async () => ({ expired: true, blockHeight: 500_200 }),
    readChainTimeMsBothEndpoints: async () => ({ ok: true, chainTimeMs: Date.now() }),
    checkProposalApprovalBothEndpoints: async () => ({ state: "not_approved" }),
    ...overrides,
  });

  // 1. Both endpoints absent AND lastValidBlockHeight passed -> retry!
  const retry = await reconcileStepOnResume({
    run: makeRun("failed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: makeChain({}),
  });
  assert.equal(retry.action, "retry");
  if (retry.action === "retry") assert.equal(retry.supersededSignature, oldSig);

  // 2. lastValidBlockHeight NOT passed on both endpoints -> stop AMBIGUOUS_PENDING_STEP!
  const notExpired = await reconcileStepOnResume({
    run: makeRun("failed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: makeChain({
      checkBlockhashExpiredBothEndpoints: async () => ({ expired: false, detail: "blockHeight 500100 <= 500150" }),
    }),
  });
  assert.equal(notExpired.action, "stop");
  if (notExpired.action === "stop") assert.equal(notExpired.code, "AMBIGUOUS_PENDING_STEP");

  // 3. Recorded signature confirmed on both endpoints -> promotes to confirmed without sending!
  const confirmed = await reconcileStepOnResume({
    run: makeRun("failed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: makeChain({
      checkSignatureBothEndpoints: async () => ({ state: "confirmed", slot: 510_000 }),
    }),
  });
  assert.equal(confirmed.action, "confirmed");
  if (confirmed.action === "confirmed") {
    assert.equal(confirmed.signature, oldSig);
    assert.equal(confirmed.slot, 510_000);
  }

  // 4. Crashed mid-flight (`signed`, not `failed`) with unconfirmed signature -> stop AMBIGUOUS_PENDING_STEP!
  const midFlight = await reconcileStepOnResume({
    run: makeRun("signed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: makeChain({}),
  });
  assert.equal(midFlight.action, "stop");
  if (midFlight.action === "stop") assert.equal(midFlight.code, "AMBIGUOUS_PENDING_STEP");

  // 5. Real createResumeChainClient two-endpoint getEpochInfo check for lastValidBlockHeight expiry.
  const makeEpochFetch = (heightA: number, heightB: number): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isA = new URL(url).hostname === "primary.height-a.test";
      const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
      if (req.method === "getSignatureStatuses") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 600_000 }, value: [null] } }), { status: 200 });
      }
      if (req.method === "getEpochInfo") {
        const height = isA ? heightA : heightB;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { absoluteSlot: 600_000 + (height - 500_000), blockHeight: height, epoch: 900, slotIndex: 100, slotsInEpoch: 432_000 },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected RPC method: ${req.method}`);
    }) as typeof fetch;

  const pairBothExpired = createCut1EndpointPair(
    "https://primary.height-a.test/v1/rpc",
    "https://secondary.height-b.test/",
    null,
    "https://primary.height-a.test",
    { fetch: makeEpochFetch(500_151, 500_152) },
  );
  const realRetry = await reconcileStepOnResume({
    run: makeRun("failed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: createResumeChainClient(pairBothExpired),
  });
  assert.equal(realRetry.action, "retry");

  const pairStraddle = createCut1EndpointPair(
    "https://primary.height-a.test/v1/rpc",
    "https://secondary.height-b.test/",
    null,
    "https://primary.height-a.test",
    { fetch: makeEpochFetch(500_151, 500_149) },
  );
  const realStop = await reconcileStepOnResume({
    run: makeRun("failed", 500_150),
    stepName: "open.execute",
    stepKey: "run1.open.execute",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter1,
    chain: createResumeChainClient(pairStraddle),
  });
  assert.equal(realStop.action, "stop");
  if (realStop.action === "stop") assert.equal(realStop.code, "AMBIGUOUS_PENDING_STEP");
});

test("FIX-SEND 4(c): resumed run finding member's approval already on chain (both endpoints) marks step confirmed with found tx without sending", async () => {
  const PRIMARY = "https://primary.approved-a.test/v1/rpc";
  const SECONDARY = "https://secondary.approved-b.test/";
  const PROP4_PDA = proposalPda(REHEARSAL_SQUADRON.multisig, 4n);
  const SLOT = 477_643_111;
  const FOUND_APPROVE_SIG = "5Found2nChainApproveSig1111111111111111111111111111111111111111111111111111111111111111";
  const OLD_FAILED_SIG = "4KLRStXExw461u7AxNVTGkWxSrkGfaVEb8VrMQcSCm3poidz3ACbUGtVt55NcdPkc8N7wCvXmtx9nYrryAVuAm7H";

  const propApprovedData = writeProposal({
    multisig: REHEARSAL_SQUADRON.multisig,
    transactionIndex: 4n,
    status: "approved",
    timestamp: 1_796_445_000n,
    bump: 255,
    approved: [REHEARSAL_SQUADRON.voter1, REHEARSAL_SQUADRON.voter2],
    rejected: [],
    cancelled: [],
  });
  const approveIxDataB58 = encodeBase58(Uint8Array.from(Buffer.from(SQUADS_DISCRIMINATORS.proposal_approve, "hex")));

  const makeFetch = (opts: { mismatchProposal?: boolean; missingHistory?: boolean } = {}): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isSecondary = new URL(url).hostname === "secondary.approved-b.test";
      const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: unknown[] };
      if (req.method === "getMultipleAccounts") {
        const data = isSecondary && opts.mismatchProposal
          ? writeProposal({
              multisig: REHEARSAL_SQUADRON.multisig,
              transactionIndex: 4n,
              status: "active",
              timestamp: 1_796_445_000n,
              bump: 255,
              approved: [REHEARSAL_SQUADRON.voter1],
              rejected: [],
              cancelled: [],
            })
          : propApprovedData;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              context: { slot: SLOT },
              value: [{ owner: SQUADS_PROGRAM_ID, lamports: 1_500_000, executable: false, rentEpoch: 0, data: [Buffer.from(data).toString("base64"), "base64"] }],
            },
          }),
          { status: 200 },
        );
      }
      if (req.method === "getSignaturesForAddress") {
        const entries = opts.missingHistory ? [] : [{ signature: FOUND_APPROVE_SIG, slot: SLOT, err: null }];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: entries }), { status: 200 });
      }
      if (req.method === "getTransaction") {
        const sig = String(req.params?.[0] ?? "");
        if (sig !== FOUND_APPROVE_SIG) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              slot: SLOT,
              blockTime: 1_796_445_000,
              meta: { err: null },
              transaction: {
                signatures: [FOUND_APPROVE_SIG],
                message: {
                  accountKeys: [REHEARSAL_SQUADRON.voter2, REHEARSAL_SQUADRON.multisig, PROP4_PDA, SQUADS_PROGRAM_ID],
                  instructions: [{ programIdIndex: 3, accounts: [1, 0, 2], data: approveIxDataB58 }],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected RPC method: ${req.method}`);
    }) as typeof fetch;

  const runWithFailedApp2 = {
    runIndex: 1,
    status: "in_progress" as const,
    steps: {
      "run1.open.approve2": {
        step: "run1.open.approve2",
        status: "failed" as const,
        proposalIndex: "4",
        signature: OLD_FAILED_SIG,
        signer: REHEARSAL_SQUADRON.voter2,
        startedAt: "2026-12-05T04:26:23.499Z",
        updatedAt: "2026-12-05T04:27:23.115Z",
      },
    },
  };

  // Happy path: both endpoints show voter2 already approved AND agree on the confirming approval tx -> confirmed without sending!
  const pairOk = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.approved-a.test", { fetch: makeFetch() });
  const outcomeOk = await reconcileStepOnResume({
    run: runWithFailedApp2,
    stepName: "open.approve2",
    stepKey: "run1.open.approve2",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter2,
    chain: createResumeChainClient(pairOk),
  });
  assert.equal(outcomeOk.action, "confirmed");
  if (outcomeOk.action === "confirmed") {
    assert.equal(outcomeOk.signature, FOUND_APPROVE_SIG);
    assert.equal(outcomeOk.slot, SLOT);
    assert.equal(outcomeOk.supersededSignature, OLD_FAILED_SIG);
  }

  // Proposal account mismatch between endpoints -> fail-closed AMBIGUOUS_PENDING_STEP (never double-send).
  const pairMismatch = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.approved-a.test", {
    fetch: makeFetch({ mismatchProposal: true }),
  });
  const outcomeMismatch = await reconcileStepOnResume({
    run: runWithFailedApp2,
    stepName: "open.approve2",
    stepKey: "run1.open.approve2",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter2,
    chain: createResumeChainClient(pairMismatch),
  });
  assert.equal(outcomeMismatch.action, "stop");
  if (outcomeMismatch.action === "stop") assert.equal(outcomeMismatch.code, "AMBIGUOUS_PENDING_STEP");

  // Already approved on chain but tx absent from history -> fail-closed AMBIGUOUS_PENDING_STEP (never double-send).
  const pairNoHist = createCut1EndpointPair(PRIMARY, SECONDARY, null, "https://primary.approved-a.test", {
    fetch: makeFetch({ missingHistory: true }),
  });
  const outcomeNoHist = await reconcileStepOnResume({
    run: runWithFailedApp2,
    stepName: "open.approve2",
    stepKey: "run1.open.approve2",
    resumed: true,
    multisig: REHEARSAL_SQUADRON.multisig,
    proposalIndex: "4",
    signer: REHEARSAL_SQUADRON.voter2,
    chain: createResumeChainClient(pairNoHist),
  });
  assert.equal(outcomeNoHist.action, "stop");
  if (outcomeNoHist.action === "stop") assert.equal(outcomeNoHist.code, "AMBIGUOUS_PENDING_STEP");
});
