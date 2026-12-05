/**
 * Offline unit tests for `--mode create-dry` and `--mode create-live`:
 * - CLI option parsing & live safety refusals (caps, ceiling 20000000, journal, member, key file, 1 run)
 * - Crash-safe create journal atomic write, reconcile, skip, and one-create-per-journal refusal
 * - Wire-transaction decoder & verifier built on real LiteSVM Squads v4 `multisig_create_v2` bytes:
 *   accepts the right transaction and refuses: extra instruction, wrong member/permissions,
 *   wrong threshold, wrong time lock, different program, fee above cap, wrong treasury,
 *   controlled multisig, wrong rent collector, wrong shown address, bad create-key signature,
 *   and blockhash not valid on both endpoints
 * - Guarded wallet controller (`dry-refuse` and `live-guarded` signing + LiteSVM execution)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { AccountInfo, Address, Rpc } from "@opensquadron/contracts";
import { createSquadsCreateBuilders } from "@opensquadron/squads";
import { makeSvm, SQUADS } from "@opensquadron/testkit";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { ConfigError, parseArgs, REHEARSAL_SQUADRON } from "../config.ts";
import { squadsMultisigAccountSize } from "./chain.ts";
import {
  CreateJournalError,
  openOrCreateCreateJournal,
  planCreateResume,
  recordCreateBeforeSign,
  recordCreateConfirmed,
  recordCreateFailed,
  recordCreateSigned,
  saveCreateJournalAtomic,
} from "./journal.ts";
import {
  CREATE_DEFAULT_MAX_LAMPORTS,
  CREATE_HARD_MAX_LAMPORTS,
  createGuardedCreateWalletController,
  CreateWalletGuardError,
  inspectAndVerifyCreateRequest,
  verifyCreateTransactionWithBlockhash,
} from "./verify.ts";
import type { ExpectedCreateAction } from "./verify.ts";

// ---- 1. CLI option parsing for create-dry and create-live ----

test("parseArgs validates create-dry defaults and create-live safety requirements", () => {
  const dry = parseArgs(["--mode", "create-dry"], {});
  assert.equal(dry.mode, "create-dry");
  assert.equal(dry.runs, 1);
  assert.equal(dry.caps.maxLamports, CREATE_DEFAULT_MAX_LAMPORTS);
  assert.equal(dry.keyFiles, null);

  const dryWithMember = parseArgs(
    ["--mode", "create-dry", "--create-member", REHEARSAL_SQUADRON.voter2, "--max-lamports", "20000000"],
    {},
  );
  assert.equal(dryWithMember.createMember, REHEARSAL_SQUADRON.voter2);
  assert.equal(dryWithMember.caps.maxLamports, CREATE_HARD_MAX_LAMPORTS);

  // Exceeding create hard ceiling (20,000,000 lamports) is refused in both create-dry and create-live
  assert.throws(
    () => parseArgs(["--mode", "create-dry", "--max-lamports", "20000001"], {}),
    (e: unknown) => e instanceof ConfigError && e.code === "CAP_EXCEEDS_CEILING",
  );

  // --runs > 1 refused for create modes (one create per journal)
  assert.throws(
    () => parseArgs(["--mode", "create-dry", "--runs", "2"], {}),
    (e: unknown) => e instanceof ConfigError && e.code === "INVALID_RUNS",
  );

  const liveEnv = { OSQ_MEMBER1_KEY_FILE: "/keys/m1.json" };
  const memberFlags = ["--create-member", REHEARSAL_SQUADRON.voter2];

  // Missing --i-understand-real-funds
  assert.throws(
    () =>
      parseArgs(
        ["--mode", "create-live", ...memberFlags, "--max-lamports", "10000000", "--journal", "c.json"],
        liveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_CONFIRM_REQUIRED",
  );
  // Missing --max-lamports
  assert.throws(
    () =>
      parseArgs(
        ["--mode", "create-live", "--i-understand-real-funds", ...memberFlags, "--journal", "c.json"],
        liveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_CAPS_REQUIRED",
  );
  // Missing --journal
  assert.throws(
    () =>
      parseArgs(
        ["--mode", "create-live", "--i-understand-real-funds", ...memberFlags, "--max-lamports", "10000000"],
        liveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_JOURNAL_REQUIRED",
  );
  // Missing --create-member
  assert.throws(
    () =>
      parseArgs(
        ["--mode", "create-live", "--i-understand-real-funds", "--max-lamports", "10000000", "--journal", "c.json"],
        liveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "CREATE_MEMBER_REQUIRED",
  );
  // Missing OSQ_MEMBER1_KEY_FILE
  assert.throws(
    () =>
      parseArgs(
        [
          "--mode",
          "create-live",
          "--i-understand-real-funds",
          ...memberFlags,
          "--max-lamports",
          "10000000",
          "--journal",
          "c.json",
        ],
        {},
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "LIVE_KEY_FILES_REQUIRED",
  );
  // Above hard ceiling 20000000 refused in create-live
  assert.throws(
    () =>
      parseArgs(
        [
          "--mode",
          "create-live",
          "--i-understand-real-funds",
          ...memberFlags,
          "--max-lamports",
          "20000001",
          "--journal",
          "c.json",
        ],
        liveEnv,
      ),
    (e: unknown) => e instanceof ConfigError && e.code === "CAP_EXCEEDS_CEILING",
  );

  // Valid create-live config accepted with only OSQ_MEMBER1_KEY_FILE
  const liveCfg = parseArgs(
    [
      "--mode",
      "create-live",
      "--i-understand-real-funds",
      ...memberFlags,
      "--max-lamports",
      "10000000",
      "--journal",
      "create-1.json",
    ],
    liveEnv,
  );
  assert.equal(liveCfg.mode, "create-live");
  assert.equal(liveCfg.runs, 1);
  assert.equal(liveCfg.caps.maxLamports, "10000000");
  assert.equal(liveCfg.createMember, REHEARSAL_SQUADRON.voter2);
  assert.equal(liveCfg.keyFiles?.member1KeyFile, "/keys/m1.json");
});

// ---- 2. Create journal atomic persistence and never-twice rules ----

test("create journal writes atomically, reconciles pending_sign/signed, skips confirmed, and refuses reuse after completion", () => {
  const dir = mkdtempSync(join(tmpdir(), "create-journal-test-"));
  try {
    const jPath = join(dir, "create-live.json");
    const spec = {
      baseUrl: "https://app.opensquadron.com",
      creator: REHEARSAL_SQUADRON.voter1,
      member2: REHEARSAL_SQUADRON.voter2,
      threshold: 2,
      timeLockSec: 60,
      maxLamports: "10000000",
    };

    const { journal, resumed } = openOrCreateCreateJournal(jPath, spec);
    assert.equal(resumed, false);
    assert.equal(planCreateResume(journal).action, "execute");

    // Pre-sign write -> resume must reconcile (never send twice)
    const createKey = Keypair.generate().publicKey.toBase58();
    const msig = multisigPda(createKey);
    const v0 = vaultPda(msig, 0);
    recordCreateBeforeSign(jPath, journal, {
      createKey,
      multisig: msig,
      vault0: v0,
      messageHash: "ab".repeat(32),
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      estimatedLamports: "1666080",
    });
    const reopen1 = openOrCreateCreateJournal(jPath, spec);
    assert.equal(reopen1.resumed, true);
    assert.equal(planCreateResume(reopen1.journal).action, "reconcile");

    // Signed -> still reconcile
    recordCreateSigned(jPath, reopen1.journal, {
      createKey,
      multisig: msig,
      vault0: v0,
      messageHash: "ab".repeat(32),
      signature: "5CreateSig111111111111111111111111111111111111111111111111111111",
    });
    assert.equal(planCreateResume(reopen1.journal).action, "reconcile");

    // Confirmed -> skip on resume
    recordCreateConfirmed(jPath, reopen1.journal, {
      multisig: msig,
      createKey,
      slot: 477650000,
      actualLamportsOutflow: "1666080",
    });
    const reopen2 = openOrCreateCreateJournal(jPath, spec);
    assert.equal(planCreateResume(reopen2.journal).action, "skip");

    // Refused/failed without signature (on fresh journal) can execute again
    const j2Path = join(dir, "refused.json");
    const { journal: j2 } = openOrCreateCreateJournal(j2Path, spec);
    recordCreateFailed(j2Path, j2, "refused", "wallet guard refused");
    assert.equal(planCreateResume(j2).action, "execute");

    // Mismatched member2 refused
    assert.throws(
      () => openOrCreateCreateJournal(jPath, { ...spec, member2: REHEARSAL_SQUADRON.agent }),
      (e: unknown) => e instanceof CreateJournalError && e.code === "JOURNAL_MEMBER_MISMATCH",
    );

    // Completed journal refuses reuse (one create per journal)
    reopen2.journal.status = "completed";
    saveCreateJournalAtomic(jPath, reopen2.journal);
    assert.throws(
      () => openOrCreateCreateJournal(jPath, spec),
      (e: unknown) => e instanceof CreateJournalError && e.code === "JOURNAL_ALREADY_COMPLETED",
    );

    // Corrupt journal refused
    const badPath = join(dir, "bad.json");
    writeFileSync(badPath, "{broken", "utf8");
    assert.throws(
      () => openOrCreateCreateJournal(badPath, spec),
      (e: unknown) => e instanceof CreateJournalError && e.code === "JOURNAL_CORRUPT",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. Wire transaction decode check & guarded wallet on LiteSVM Squads v4 bytes ----

function makeCreateFixture(creationFeeLamports = 0n) {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const creator = Keypair.generate();
  const member2 = Keypair.generate();
  const treasury = Keypair.generate().publicKey;
  svm.airdrop(creator.publicKey, 5_000_000_000n);
  svm.airdrop(treasury, 1_000_000_000n);

  const cfgAcct = svm.getAccount(SQUADS.programConfig)!;
  const cfgData = Buffer.from(cfgAcct.data);
  cfgData.writeBigUInt64LE(creationFeeLamports, 40);
  treasury.toBuffer().copy(cfgData, 48);
  svm.setAccount(SQUADS.programConfig, { ...cfgAcct, data: cfgData });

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

  const rpc: Rpc = {
    endpoint: "http://127.0.0.1:8899",
    getAccount: async (a) => readAcct(a),
    getAccounts: async (list) => list.map(readAcct),
    readVerified: async (list) => {
      const accounts = list.map(readAcct);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ["http://127.0.0.1:8899", "http://localhost:8899"],
          accounts: list.map((address, i) => ({
            address,
            dataHash: accounts[i] ? "ok" : "missing",
            slot: Number(svm.getClock().slot),
          })),
        },
      };
    },
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: 1000,
      slot: Number(svm.getClock().slot),
    }),
    simulate: async () => ({ err: null, logs: [], unitsConsumed: 50_000, slot: Number(svm.getClock().slot) }),
    send: async () => {
      throw new Error("offline test rpc does not send");
    },
    getSignatureStatuses: async () => [],
  };

  const creatorAddr = creator.publicKey.toBase58();
  const member2Addr = member2.publicKey.toBase58();
  const rentLamports = "1656080";
  const expected: ExpectedCreateAction = {
    creator: creatorAddr,
    members: [
      { key: creatorAddr, initiate: true, vote: true, execute: true },
      { key: member2Addr, initiate: true, vote: true, execute: true },
    ],
    threshold: 2,
    timeLockSec: 60,
    rentCollector: "vault0",
    programConfig: {
      treasury: treasury.toBase58(),
      creationFeeLamports: creationFeeLamports.toString(),
    },
    multisigRentLamports: rentLamports,
    maxLamports: CREATE_DEFAULT_MAX_LAMPORTS,
  };

  return { svm, rpc, creator, member2, treasury, expected };
}

function buildCustomCreateTx(params: {
  readonly blockhash: string;
  readonly creator: Keypair;
  readonly createKey: Keypair;
  readonly treasury: PublicKey;
  readonly members: { key: PublicKey; mask: number }[];
  readonly threshold: number;
  readonly timeLock: number;
  readonly configAuthority?: PublicKey | null;
  readonly rentCollector?: PublicKey | null;
  readonly extraInstructions?: TransactionInstruction[];
  readonly preInstructions?: TransactionInstruction[];
  readonly signCreateKey?: boolean;
}): string {
  const [multisigKey] = squads.getMultisigPda({ createKey: params.createKey.publicKey });
  const rentCollector =
    params.rentCollector !== undefined
      ? params.rentCollector
      : squads.getVaultPda({ multisigPda: multisigKey, index: 0 })[0];
  const createIx = squads.instructions.multisigCreateV2({
    treasury: params.treasury,
    creator: params.creator.publicKey,
    multisigPda: multisigKey,
    configAuthority: params.configAuthority ?? null,
    timeLock: params.timeLock,
    threshold: params.threshold,
    rentCollector,
    members: params.members.map((m) => ({ key: m.key, permissions: { mask: m.mask } })),
    createKey: params.createKey.publicKey,
  });
  const msg = new TransactionMessage({
    payerKey: params.creator.publicKey,
    recentBlockhash: params.blockhash,
    instructions: [
      ...(params.preInstructions ?? []),
      createIx,
      ...(params.extraInstructions ?? []),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  if (params.signCreateKey !== false) {
    tx.sign([params.createKey]);
  }
  return Buffer.from(tx.serialize()).toString("base64");
}

test("decode check accepts valid multisig_create_v2 and refuses every tampering & cap violation", async () => {
  assert.equal(squadsMultisigAccountSize(2), 198);

  const { svm, rpc, creator, member2, treasury, expected } = makeCreateFixture(0n);
  const prepared = await createSquadsCreateBuilders(rpc).createSquadron({
    creator: expected.creator,
    members: expected.members.map((m) => ({ ...m, kind: "human" as const })),
    threshold: expected.threshold,
    timeLockSec: expected.timeLockSec,
    rentCollector: "vault0",
  });

  // (a) Valid creation transaction passes every check including shown short address
  const shortShown = `${prepared.multisig.slice(0, 4)}…${prepared.multisig.slice(-4)}`;
  const ok = inspectAndVerifyCreateRequest(prepared.txB64, { ...expected, shownMultisigShort: shortShown });
  assert.equal(ok.ok, true, ok.ok ? "" : `${ok.code}: ${ok.reason}`);
  if (ok.ok) {
    assert.equal(ok.multisig, prepared.multisig);
    assert.equal(ok.threshold, 2);
    assert.equal(ok.timeLockSec, 60);
    assert.equal(ok.configAuthority, null);
    assert.equal(ok.treasury, treasury.toBase58());
    assert.equal(ok.totalEstimatedLamports, "1666080");
  }

  // (b) Refuses an extra instruction (System transfer appended alongside multisig_create_v2)
  const other = Keypair.generate().publicKey;
  const extraSystemB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
    extraInstructions: [
      SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: other, lamports: 10_000 }),
    ],
  });
  const extraSystemRes = inspectAndVerifyCreateRequest(extraSystemB64, expected);
  assert.equal(extraSystemRes.ok, false);
  if (!extraSystemRes.ok) assert.equal(extraSystemRes.code, "UNEXPECTED_PROGRAM");

  // (b2) Refuses an extra Squads instruction (two multisig_create_v2 instructions)
  const ckA = Keypair.generate();
  const ckB = Keypair.generate();
  const [msigB] = squads.getMultisigPda({ createKey: ckB.publicKey });
  const secondCreateIx = squads.instructions.multisigCreateV2({
    treasury,
    creator: creator.publicKey,
    multisigPda: msigB,
    configAuthority: null,
    timeLock: 60,
    threshold: 2,
    rentCollector: squads.getVaultPda({ multisigPda: msigB, index: 0 })[0],
    members: [
      { key: creator.publicKey, permissions: { mask: 7 } },
      { key: member2.publicKey, permissions: { mask: 7 } },
    ],
    createKey: ckB.publicKey,
  });
  const twoSquadsMsg = new TransactionMessage({
    payerKey: creator.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [
      squads.instructions.multisigCreateV2({
        treasury,
        creator: creator.publicKey,
        multisigPda: squads.getMultisigPda({ createKey: ckA.publicKey })[0],
        configAuthority: null,
        timeLock: 60,
        threshold: 2,
        rentCollector: squads.getVaultPda({ multisigPda: squads.getMultisigPda({ createKey: ckA.publicKey })[0], index: 0 })[0],
        members: [
          { key: creator.publicKey, permissions: { mask: 7 } },
          { key: member2.publicKey, permissions: { mask: 7 } },
        ],
        createKey: ckA.publicKey,
      }),
      secondCreateIx,
    ],
  }).compileToV0Message();
  const twoSquadsTx = new VersionedTransaction(twoSquadsMsg);
  twoSquadsTx.sign([ckA, ckB]);
  const extraSquadsRes = inspectAndVerifyCreateRequest(Buffer.from(twoSquadsTx.serialize()).toString("base64"), expected);
  assert.equal(extraSquadsRes.ok, false);
  if (!extraSquadsRes.ok) assert.equal(extraSquadsRes.code, "EXTRA_INSTRUCTION");

  // (c) Refuses a wrong member (different pubkey) and wrong member permissions
  const wrongMemberB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: other, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
  });
  const wrongMemberRes = inspectAndVerifyCreateRequest(wrongMemberB64, expected);
  assert.equal(wrongMemberRes.ok, false);
  if (!wrongMemberRes.ok) assert.equal(wrongMemberRes.code, "MEMBER_MISMATCH");

  const wrongPermB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 3 }, // missing execute bit
    ],
    threshold: 2,
    timeLock: 60,
  });
  const wrongPermRes = inspectAndVerifyCreateRequest(wrongPermB64, expected);
  assert.equal(wrongPermRes.ok, false);
  if (!wrongPermRes.ok) assert.equal(wrongPermRes.code, "MEMBER_MISMATCH");

  // (d) Refuses a wrong threshold
  const wrongThreshB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 1,
    timeLock: 60,
  });
  const wrongThreshRes = inspectAndVerifyCreateRequest(wrongThreshB64, expected);
  assert.equal(wrongThreshRes.ok, false);
  if (!wrongThreshRes.ok) assert.equal(wrongThreshRes.code, "THRESHOLD_MISMATCH");

  // (e) Refuses a wrong time lock
  const wrongLockB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 0,
  });
  const wrongLockRes = inspectAndVerifyCreateRequest(wrongLockB64, expected);
  assert.equal(wrongLockRes.ok, false);
  if (!wrongLockRes.ok) assert.equal(wrongLockRes.code, "TIMELOCK_MISMATCH");

  // (f) Refuses a different program altogether (System transfer instead of Squads)
  const diffProgMsg = new TransactionMessage({
    payerKey: creator.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: other, lamports: 500_000 })],
  }).compileToV0Message();
  const diffProgB64 = Buffer.from(new VersionedTransaction(diffProgMsg).serialize()).toString("base64");
  const diffProgRes = inspectAndVerifyCreateRequest(diffProgB64, expected);
  assert.equal(diffProgRes.ok, false);
  if (!diffProgRes.ok) assert.equal(diffProgRes.code, "UNEXPECTED_PROGRAM");

  // (g) Refuses a fee above the cap (both total creation cost > maxLamports AND priority fee > cap)
  const overLamportsCap = inspectAndVerifyCreateRequest(prepared.txB64, {
    ...expected,
    maxLamports: "1000000", // below 1,666,080 estimated cost
  });
  assert.equal(overLamportsCap.ok, false);
  if (!overLamportsCap.ok) assert.equal(overLamportsCap.code, "FEE_CAP_EXCEEDED");

  const highPriorityB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
    preInstructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }), // 200,000 lamports > 20,000 priority cap
    ],
  });
  const highPriorityRes = inspectAndVerifyCreateRequest(highPriorityB64, expected);
  assert.equal(highPriorityRes.ok, false);
  if (!highPriorityRes.ok) assert.equal(highPriorityRes.code, "TXCHECK_PRIORITYFEETOOHIGH");

  // (h) Refuses controlled multisig, wrong treasury, wrong rent collector, wrong shown address, unsigned createKey
  const controlledB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
    configAuthority: creator.publicKey,
  });
  const controlledRes = inspectAndVerifyCreateRequest(controlledB64, expected);
  assert.equal(controlledRes.ok, false);
  if (!controlledRes.ok) assert.equal(controlledRes.code, "CONTROLLED_MULTISIG");

  const wrongTreasuryRes = inspectAndVerifyCreateRequest(prepared.txB64, {
    ...expected,
    programConfig: { treasury: other.toBase58(), creationFeeLamports: "0" },
  });
  assert.equal(wrongTreasuryRes.ok, false);
  if (!wrongTreasuryRes.ok) assert.equal(wrongTreasuryRes.code, "TREASURY_MISMATCH");

  const wrongRentCollectorB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
    rentCollector: null,
  });
  const wrongRentRes = inspectAndVerifyCreateRequest(wrongRentCollectorB64, expected);
  assert.equal(wrongRentRes.ok, false);
  if (!wrongRentRes.ok) assert.equal(wrongRentRes.code, "RENT_COLLECTOR_MISMATCH");

  const wrongShownRes = inspectAndVerifyCreateRequest(prepared.txB64, {
    ...expected,
    shownMultisigShort: "1111…1111",
  });
  assert.equal(wrongShownRes.ok, false);
  if (!wrongShownRes.ok) assert.equal(wrongShownRes.code, "SHOWN_ADDRESS_MISMATCH");

  const unsignedCreateKeyB64 = buildCustomCreateTx({
    blockhash: svm.latestBlockhash(),
    creator,
    createKey: Keypair.generate(),
    treasury,
    members: [
      { key: creator.publicKey, mask: 7 },
      { key: member2.publicKey, mask: 7 },
    ],
    threshold: 2,
    timeLock: 60,
    signCreateKey: false,
  });
  const unsignedRes = inspectAndVerifyCreateRequest(unsignedCreateKeyB64, expected);
  assert.equal(unsignedRes.ok, false);
  if (!unsignedRes.ok) assert.equal(unsignedRes.code, "INVALID_CREATE_KEY_SIGNATURE");

  // (i) Async blockhash check refuses when either endpoint says false
  const bhInvalid = await verifyCreateTransactionWithBlockhash(prepared.txB64, expected, async (blockhash) => ({
    blockhash,
    valid: false,
    primaryValid: true,
    secondaryValid: false,
    endpoints: ["https://primary.test", "https://secondary.test"],
  }));
  assert.equal(bhInvalid.ok, false);
  if (!bhInvalid.ok) assert.equal(bhInvalid.code, "BLOCKHASH_NOT_VALID_ON_BOTH_ENDPOINTS");

  const bhValid = await verifyCreateTransactionWithBlockhash(prepared.txB64, expected, async (blockhash) => ({
    blockhash,
    valid: true,
    primaryValid: true,
    secondaryValid: true,
    endpoints: ["https://primary.test", "https://secondary.test"],
  }));
  assert.equal(bhValid.ok, true);
  if (bhValid.ok) assert.equal(bhValid.blockhashConfirmedOnBoth, true);
});

test("guarded create wallet dry-refuse produces 0 signatures and live-guarded signs cleanly and lands on LiteSVM", async () => {
  const { svm, rpc, creator, expected } = makeCreateFixture(0n);
  const prepared = await createSquadsCreateBuilders(rpc).createSquadron({
    creator: expected.creator,
    members: expected.members.map((m) => ({ ...m, kind: "human" as const })),
    threshold: expected.threshold,
    timeLockSec: expected.timeLockSec,
    rentCollector: "vault0",
  });

  const okBlockhash = async (blockhash: string) => ({
    blockhash,
    valid: true,
    primaryValid: true,
    secondaryValid: true,
    endpoints: ["https://primary.test", "https://secondary.test"] as const,
  });

  // Dry-refuse verifies then refuses with DRY_RUN_REFUSE_SIGN
  const dryWallet = createGuardedCreateWalletController(
    { kind: "dry-refuse", publicKey: expected.creator, checkBlockhash: okBlockhash },
    "Create Dry Stub",
  );
  dryWallet.setExpected(expected);
  await assert.rejects(
    dryWallet.handleSignRequest(prepared.txB64),
    (e: unknown) => e instanceof CreateWalletGuardError && e.code === "DRY_RUN_REFUSE_SIGN",
  );
  assert.equal(dryWallet.requests.length, 1);
  assert.equal(dryWallet.requests[0]!.verification.ok, true);
  assert.equal(dryWallet.requests[0]!.signed, false);

  // Live-guarded runs beforeSign -> signs -> preserves createKey signature -> afterSign -> lands on LiteSVM
  const events: string[] = [];
  const liveWallet = createGuardedCreateWalletController(
    {
      kind: "live-guarded",
      signer: creator,
      checkBlockhash: okBlockhash,
      beforeSign: () => {
        events.push("beforeSign");
      },
      afterSign: () => {
        events.push("afterSign");
      },
    },
    "Create Live Wallet",
  );
  liveWallet.setExpected(expected);
  const signed = await liveWallet.handleSignRequest(prepared.txB64);
  assert.deepEqual(events, ["beforeSign", "afterSign"]);
  assert.match(signed.signature, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

  const landed = svm.sendTransaction(VersionedTransaction.deserialize(Buffer.from(signed.signedB64, "base64")));
  assert.equal("err" in landed && typeof landed.err === "function", false, "multisig_create_v2 failed on LiteSVM");
  const acct = svm.getAccount(new PublicKey(prepared.multisig));
  assert.ok(acct, "expected newly created Multisig account on LiteSVM");
  const msigState = squads.accounts.Multisig.deserialize(acct.data)[0];
  assert.equal(msigState.threshold, 2);
  assert.equal(msigState.timeLock, 60);
  assert.equal(msigState.members.length, 2);
  assert.ok(msigState.configAuthority.equals(PublicKey.default));
});
