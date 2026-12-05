/**
 * Offline test suite for Cut 1 proof collection & verification (`QA-04`).
 *
 * Uses real recorded mainnet transactions (read-only) from `tools/proof/ven02/receipts/`,
 * `tools/proof/ven07/receipts/`, and `tools/gates/j1/receipts/`, plus Borsh-serialized Squads
 * accounts matching the rehearsal squadron (`proof/rig.json`), over an in-memory dual-endpoint
 * RPC transport. Zero network requests are made.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { accounts } from '@sqds/multisig';
import BN from 'bn.js';
import { extractSignatures } from '../../../apps/web/src/features/proof/extract.ts';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import { SQUADS_PROGRAM_ID, proposalPda } from '@opensquadron/txcheck';
import { PERCOLATOR_PROGRAM_ID } from '@opensquadron/venue-percolator';
import { PHOENIX_ETERNAL_PROGRAM_ID } from '@opensquadron/venue-phoenix';
import { collectJournals, CollectError, writeProofAtomic } from './collect.mjs';
import {
  computeContentSha256,
  REHEARSAL_SQUADRON,
  sha256Hex,
  validateOfflineConsistency,
  validateProofSchema,
} from './common.mjs';
import {
  verifyApproveTransaction,
  verifyCreateTransaction,
  verifyExecuteTransaction,
} from './decode-tx.mjs';
import { formatSummaryLine, verifyCut1, verifyCut1Proof } from './verify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

// Rehearsal squadron createKey recorded in tools/rig/squadrons/state.json
const REHEARSAL_CREATE_KEY = '6cHwVtW76vSQjDc9MnDteZc4eE3KPng2qwwPiTtthVjr';
const RPC_A = 'https://rpc-a.example';
const RPC_B = 'https://rpc-b.example';

function readRepoJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
}

const ven02 = readRepoJson('proof/ven02.json');
const ven04 = readRepoJson('proof/ven04.json');
const ven07 = readRepoJson('proof/ven07.json');
const j1 = readRepoJson('proof/gates/j1.json');

const ven02OpenKeeper = ven02.cycles.open.keeperTransactions[0];
const ven02CloseKeeper = ven02.cycles.close.keeperTransactions[0];

const TX_FIXTURES = {
  openCreate: readRepoJson(ven02.steps['open-create'].transaction.path),
  openApprove1: readRepoJson(ven02.steps['open-approve-1'].transaction.path),
  openApprove2: readRepoJson(ven02.steps['open-approve-2'].transaction.path),
  openExecute: readRepoJson(ven02.steps['open-execute'].transaction.path),
  openFill: readRepoJson(ven02OpenKeeper.transaction.path),
  closeCreate: readRepoJson(ven02.steps['close-create'].transaction.path),
  closeApprove1: readRepoJson(ven02.steps['close-approve-1'].transaction.path),
  closeApprove2: readRepoJson(ven02.steps['close-approve-2'].transaction.path),
  closeExecute: readRepoJson(ven02.steps['close-execute'].transaction.path),
  closeFill: readRepoJson(ven02CloseKeeper.transaction.path),
};

// Build a valid Borsh-serialized Squads v4 Multisig account matching the rehearsal squadron
function buildRehearsalMultisigAccount({ threshold = 2, timeLock = 60, staleTransactionIndex = 0, transactionIndex = 2 } = {}) {
  const [, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from('multisig'), Buffer.from('multisig'), new PublicKey(REHEARSAL_CREATE_KEY).toBuffer()],
    new PublicKey(SQUADS_PROGRAM_ID),
  );
  const ms = accounts.Multisig.fromArgs({
    createKey: new PublicKey(REHEARSAL_CREATE_KEY),
    configAuthority: PublicKey.default,
    threshold,
    timeLock,
    transactionIndex: new BN(transactionIndex),
    staleTransactionIndex: new BN(staleTransactionIndex),
    rentCollector: new PublicKey(REHEARSAL_SQUADRON.vault),
    bump,
    members: [
      { key: new PublicKey(REHEARSAL_SQUADRON.voter1), permissions: { mask: 7 } },
      { key: new PublicKey(REHEARSAL_SQUADRON.voter2), permissions: { mask: 7 } },
      { key: new PublicKey(REHEARSAL_SQUADRON.agent), permissions: { mask: 1 } },
    ],
  });
  const [buf] = ms.serialize();
  return {
    owner: SQUADS_PROGRAM_ID,
    lamports: 1_823_720,
    executable: false,
    data: [Buffer.from(buf).toString('base64'), 'base64'],
  };
}

function buildExecutedProposalAccount(index, approvers) {
  const idx = BigInt(index);
  const le = Buffer.alloc(8);
  le.writeBigUInt64LE(idx);
  const [, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from('multisig'), new PublicKey(REHEARSAL_SQUADRON.multisig).toBuffer(), Buffer.from('transaction'), le, Buffer.from('proposal')],
    new PublicKey(SQUADS_PROGRAM_ID),
  );
  const prop = accounts.Proposal.fromArgs({
    multisig: new PublicKey(REHEARSAL_SQUADRON.multisig),
    transactionIndex: new BN(index),
    status: { __kind: 'Executed', timestamp: new BN(1796422350) },
    bump,
    approved: approvers.map(k => new PublicKey(k)),
    rejected: [],
    cancelled: [],
  });
  const [buf] = prop.serialize();
  return {
    owner: SQUADS_PROGRAM_ID,
    lamports: 2_468_880,
    executable: false,
    data: [Buffer.from(buf).toString('base64'), 'base64'],
  };
}

function buildSyntheticVen02Journal(overrides = {}) {
  const s = ven02.steps;
  const now = '2026-12-04T22:20:00.000Z';
  const step = (name, src, extra = {}) => ({
    step: `run1.${name}`,
    status: 'confirmed',
    proposalIndex: name.startsWith('open.') ? '1' : '2',
    signature: src.signature,
    slot: src.slot,
    signer: src.signer,
    startedAt: now,
    updatedAt: now,
    ...extra,
  });

  return {
    format: 'opensquadron-web-int-cut1-v1',
    mode: 'live',
    baseUrl: 'https://app.opensquadron.com',
    multisig: REHEARSAL_SQUADRON.multisig,
    vault: REHEARSAL_SQUADRON.vault,
    runsPlanned: 1,
    caps: {
      maxPositionUsd: '25.00',
      maxLamports: '30000000',
      maxUsdcRaw: '15000000',
      maxNetUsdcLossRaw: '1000000',
      maxPriorityFeeLamports: '20000',
    },
    status: 'completed',
    createdAt: now,
    updatedAt: now,
    runs: [
      {
        runIndex: 1,
        status: 'completed',
        openProposalIndex: '1',
        closeProposalIndex: '2',
        positionAccount: ven02.position,
        preflight: {
          balances: {
            vaultLamports: '500000000',
            vaultUsdcRaw: '25000000',
            member1Lamports: '80000000',
            member2Lamports: '40000000',
            slots: [477536841],
            observedAt: '2026-12-04T22:11:40.000Z',
          },
          transactionIndex: '0',
          openPositions: 0,
          endpoints: [RPC_A, RPC_B],
          verifiedAt: '2026-12-04T22:11:40.000Z',
        },
        postflight: {
          balances: {
            vaultLamports: '498252480',
            vaultUsdcRaw: '24977226',
            member1Lamports: '79973000',
            member2Lamports: '39989000',
            slots: [477537534],
            observedAt: '2026-12-04T22:20:00.000Z',
          },
          spendDelta: {
            totalLamportsOutflow: '1785520',
            vaultLamportsOutflow: '1747520',
            vaultUsdcOutflowRaw: '22774',
            member1LamportsOutflow: '27000',
            member2LamportsOutflow: '11000',
            rentPayerLamportsOutflow: '0',
          },
          openPositions: 0,
          endpoints: [RPC_A, RPC_B],
          verifiedAt: '2026-12-04T22:20:00.000Z',
        },
        steps: {
          'run1.open.create': step('open.create', s['open-create']),
          'run1.open.approve1': step('open.approve1', s['open-approve-1']),
          'run1.open.approve2': step('open.approve2', s['open-approve-2']),
          'run1.open.timelock': { step: 'run1.open.timelock', status: 'confirmed', proposalIndex: '1', startedAt: now, updatedAt: now },
          'run1.open.execute': step('open.execute', s['open-execute']),
          'run1.open.fill': step('open.fill', ven02OpenKeeper),
          'run1.close.create': step('close.create', s['close-create']),
          'run1.close.approve1': step('close.approve1', s['close-approve-1']),
          'run1.close.approve2': step('close.approve2', s['close-approve-2']),
          'run1.close.timelock': { step: 'run1.close.timelock', status: 'confirmed', proposalIndex: '2', startedAt: now, updatedAt: now },
          'run1.close.execute': step('close.execute', s['close-execute']),
          'run1.close.fill': step('close.fill', ven02CloseKeeper),
        },
      },
    ],
    ...overrides,
  };
}

/** Builds an in-memory dual-endpoint RPC fixture transport from recorded mainnet transactions. */
function makeMockRpcFetch(options = {}) {
  const s = ven02.steps;
  const baseTxs = new Map([
    [s['open-create'].signature, { ...structuredClone(TX_FIXTURES.openCreate), slot: s['open-create'].slot }],
    [s['open-approve-1'].signature, { ...structuredClone(TX_FIXTURES.openApprove1), slot: s['open-approve-1'].slot }],
    [s['open-approve-2'].signature, { ...structuredClone(TX_FIXTURES.openApprove2), slot: s['open-approve-2'].slot }],
    [s['open-execute'].signature, { ...structuredClone(TX_FIXTURES.openExecute), slot: s['open-execute'].slot }],
    [ven02OpenKeeper.signature, { ...structuredClone(TX_FIXTURES.openFill), slot: ven02OpenKeeper.slot }],
    [s['close-create'].signature, { ...structuredClone(TX_FIXTURES.closeCreate), slot: s['close-create'].slot }],
    [s['close-approve-1'].signature, { ...structuredClone(TX_FIXTURES.closeApprove1), slot: s['close-approve-1'].slot }],
    [s['close-approve-2'].signature, { ...structuredClone(TX_FIXTURES.closeApprove2), slot: s['close-approve-2'].slot }],
    [s['close-execute'].signature, { ...structuredClone(TX_FIXTURES.closeExecute), slot: s['close-execute'].slot }],
    [ven02CloseKeeper.signature, { ...structuredClone(TX_FIXTURES.closeFill), slot: ven02CloseKeeper.slot }],
  ]);

  if (options.extraTxs) {
    for (const [sig, tx] of Object.entries(options.extraTxs)) baseTxs.set(sig, tx);
  }

  const prop1 = proposalPda(REHEARSAL_SQUADRON.multisig, 1n);
  const prop2 = proposalPda(REHEARSAL_SQUADRON.multisig, 2n);
  const baseAccounts = new Map([
    [REHEARSAL_SQUADRON.multisig, buildRehearsalMultisigAccount(options.multisigOpts)],
    [prop1, buildExecutedProposalAccount('1', [REHEARSAL_SQUADRON.voter1, REHEARSAL_SQUADRON.voter2])],
    [prop2, buildExecutedProposalAccount('2', [REHEARSAL_SQUADRON.voter1, REHEARSAL_SQUADRON.voter2])],
  ]);
  if (options.extraAccounts) {
    for (const [k, v] of Object.entries(options.extraAccounts)) baseAccounts.set(k, v);
  }

  let fail429Remaining = options.fail429Count ?? 0;

  return async (url, init) => {
    const endpoint = String(url);
    const isB = endpoint.startsWith(RPC_B);
    const req = JSON.parse(init.body);

    if (!isB && fail429Remaining > 0) {
      fail429Remaining -= 1;
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '0' }),
        json: async () => ({}),
      };
    }

    const respond = (result) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ jsonrpc: '2.0', id: req.id, result }),
    });

    if (req.method === 'getSignatureStatuses') {
      const sigs = req.params[0];
      const value = sigs.map(sig => {
        if (isB && options.endpointBStatusOverride?.[sig] !== undefined) return options.endpointBStatusOverride[sig];
        if (options.statusOverride?.[sig] !== undefined) return options.statusOverride[sig];
        const tx = baseTxs.get(sig);
        if (!tx) return null;
        return { slot: tx.slot, err: tx.meta.err, confirmationStatus: 'finalized' };
      });
      return respond({ context: { slot: 477537600 }, value });
    }

    if (req.method === 'getTransaction') {
      const sig = req.params[0];
      if (isB && options.endpointBTxOverride?.[sig] !== undefined) return respond(options.endpointBTxOverride[sig]);
      if (options.txOverride?.[sig] !== undefined) return respond(options.txOverride[sig]);
      return respond(baseTxs.get(sig) ?? null);
    }

    if (req.method === 'getMultipleAccounts') {
      const addrs = req.params[0];
      const value = addrs.map(a => {
        if (isB && options.endpointBAccountOverride?.[a] !== undefined) return options.endpointBAccountOverride[a];
        if (options.accountOverride?.[a] !== undefined) return options.accountOverride[a];
        return baseAccounts.get(a) ?? null;
      });
      return respond({ context: { slot: 477537600 }, value });
    }

    throw new Error(`Unexpected RPC method in mock: ${req.method}`);
  };
}

function writeTempProof(dir, doc, { writeHash = true } = {}) {
  const proofPath = join(dir, 'signatures.json');
  const hashPath = writeHash ? join(dir, 'signatures.sha256') : null;
  const { fileSha256 } = writeProofAtomic(proofPath, doc, hashPath);
  return { proofPath, hashPath, fileSha256 };
}

function resignDoc(doc) {
  const clone = structuredClone(doc);
  clone.contentSha256 = computeContentSha256(clone);
  return clone;
}

// =========================================================================
// 1. collect.mjs tests
// =========================================================================

test('collect.mjs turns a synthetic WEB-14 journal into a schema-valid proof compatible with verify.mjs and Proof page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-collect-'));
  try {
    const journal = buildSyntheticVen02Journal();
    const journalText = JSON.stringify(journal, null, 2);
    const { document, signatureCount } = await collectJournals([
      { rawText: journalText, displayPath: 'cut1-live-run1.json' },
    ]);

    assert.equal(signatureCount, 10);
    assert.equal(document.venues.length, 1);
    assert.equal(document.venues[0].venue, 'jupiter');
    assert.equal(document.journals.length, 1);
    assert.equal(document.journals[0].sha256, sha256Hex(Buffer.from(journalText, 'utf8')));
    assert.deepEqual(validateProofSchema(document), []);

    const { proofPath, hashPath, fileSha256 } = writeTempProof(dir, document);
    const offline = validateOfflineConsistency(document, { rawBytes: readFileSync(proofPath), expectedFileSha256: fileSha256 });
    assert.equal(offline.every(c => c.status === 'PASS'), true, JSON.stringify(offline.filter(c => c.status !== 'PASS')));

    // Compatible with scripts/verify/files.mjs (QA-10)
    const qa10Entries = proofEntries(document, proofPath);
    assert.equal(qa10Entries.length, 10);

    // Compatible with apps/web/src/features/proof/extract.ts (WEB-13 Proof page)
    const webEntries = extractSignatures(document, 'proof/cut1/signatures.json');
    assert.equal(webEntries.length, 10);
    assert.equal(webEntries[0].venue, 'jupiter');

    // Offline verify.mjs passes with recorded hash file
    const report = await verifyCut1Proof(proofPath, { offline: true, hashFilePath: hashPath });
    assert.equal(report.status, 'PASS');
    assert.match(formatSummaryLine(report), /^CUT1-PROOF PASS venues=1 signatures=10 checks=\d+\/\d+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collect.mjs accepts WEB-14 bundled alsoApprove (skipped_bundled) and resolves missing keeper metadata via --resolve-rpc', async () => {
  const journal = buildSyntheticVen02Journal();
  const run = journal.runs[0];
  // Simulate WEB-14 driver where Voter 1 creates + approves in one tx, and open.fill/close.fill omit slot/signer
  run.steps['run1.open.create'].signer = REHEARSAL_SQUADRON.voter1;
  run.steps['run1.open.approve1'] = {
    step: 'run1.open.approve1',
    status: 'skipped_bundled',
    proposalIndex: '1',
    signature: run.steps['run1.open.create'].signature,
    slot: run.steps['run1.open.create'].slot,
    signer: REHEARSAL_SQUADRON.voter1,
    detail: 'Bundled with vault_transaction_create via alsoApprove',
    startedAt: '2026-12-04T22:12:00.000Z',
    updatedAt: '2026-12-04T22:12:00.000Z',
  };
  delete run.steps['run1.open.fill'].slot;
  delete run.steps['run1.open.fill'].signer;
  delete run.steps['run1.close.fill'].slot;
  delete run.steps['run1.close.fill'].signer;

  // Without --resolve-rpc: refused cleanly with MISSING_STEP_METADATA
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(journal), displayPath: 'bundled.json' }]),
    err => err instanceof CollectError && err.code === 'MISSING_STEP_METADATA',
  );

  // With --resolve-rpc (in-memory dual RPC fixture): resolves keeper slot & signer cleanly
  const { document, signatureCount } = await collectJournals(
    [{ rawText: JSON.stringify(journal), displayPath: 'bundled.json' }],
    { resolveRpc: true, rpcPrimary: RPC_A, rpcSecondary: RPC_B, fetchImpl: makeMockRpcFetch() },
  );
  assert.equal(signatureCount, 9); // open.approve1 bundled into open.create
  assert.equal(document.venues[0].create.bundledApprove, true);
  assert.equal(document.venues[0].approvals.length, 1);
  assert.equal(document.venues[0].keeperFill.signer, ven02OpenKeeper.signer);
  assert.equal(document.venues[0].keeperFill.slot, ven02OpenKeeper.slot);
  assert.equal(document.venues[0].close.keeperFill.signer, ven02CloseKeeper.signer);
});

test('collect.mjs refuses missing step, duplicated step (incl. duplicate JSON key), and signature reused across roles', async () => {
  // 1. Missing step (open.approve2 deleted)
  const missingStep = buildSyntheticVen02Journal();
  delete missingStep.runs[0].steps['run1.open.approve2'];
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(missingStep), displayPath: 'missing.json' }]),
    err => err instanceof CollectError && err.code === 'MISSING_STEP',
  );

  // 2. Missing keeper fill step
  const missingFill = buildSyntheticVen02Journal();
  delete missingFill.runs[0].steps['run1.open.fill'];
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(missingFill), displayPath: 'missing-fill.json' }]),
    err => err instanceof CollectError && err.code === 'MISSING_STEP',
  );

  // 3. Duplicated step via raw duplicate JSON key in steps object
  const validJson = JSON.stringify(buildSyntheticVen02Journal());
  const dupKeyJson = validJson.replace(
    '"run1.open.approve2":{',
    '"run1.open.approve2":{"step":"run1.open.approve2","status":"confirmed"},"run1.open.approve2":{',
  );
  await assert.rejects(
    () => collectJournals([{ rawText: dupKeyJson, displayPath: 'dup-key.json' }]),
    err => err instanceof CollectError && err.code === 'DUPLICATE_STEP',
  );

  // 4. Duplicated step in array-shaped steps
  const arrDup = buildSyntheticVen02Journal();
  const listSteps = Object.values(arrDup.runs[0].steps);
  listSteps.push({ ...listSteps[0] });
  arrDup.runs[0].steps = listSteps;
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(arrDup), displayPath: 'dup-arr.json' }]),
    err => err instanceof CollectError && err.code === 'DUPLICATE_STEP',
  );

  // 5. Duplicate venue across two journals
  const j1Text = JSON.stringify(buildSyntheticVen02Journal());
  await assert.rejects(
    () => collectJournals([
      { rawText: j1Text, displayPath: 'a.json' },
      { rawText: j1Text, displayPath: 'b.json' },
    ]),
    err => err instanceof CollectError && err.code === 'DUPLICATE_STEP',
  );

  // 6. Same signature appearing in two roles (open.approve1 reuses open.create sig while confirmed)
  const reuseRole = buildSyntheticVen02Journal();
  reuseRole.runs[0].steps['run1.open.approve1'].signature = reuseRole.runs[0].steps['run1.open.create'].signature;
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(reuseRole), displayPath: 'reuse1.json' }]),
    err => err instanceof CollectError && err.code === 'DUPLICATE_SIGNATURE_ROLE',
  );

  // 7. Same signature appearing in open.execute and close.execute
  const reuseCross = buildSyntheticVen02Journal();
  reuseCross.runs[0].steps['run1.close.execute'].signature = reuseCross.runs[0].steps['run1.open.execute'].signature;
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(reuseCross), displayPath: 'reuse2.json' }]),
    err => err instanceof CollectError && err.code === 'DUPLICATE_SIGNATURE_ROLE',
  );

  // 8. Incomplete journal
  const incomplete = buildSyntheticVen02Journal({ status: 'in_progress' });
  await assert.rejects(
    () => collectJournals([{ rawText: JSON.stringify(incomplete), displayPath: 'incomplete.json' }]),
    err => err instanceof CollectError && err.code === 'INCOMPLETE_JOURNAL',
  );
});

// =========================================================================
// 2. verify.mjs against recorded RPC fixtures — PASS case
// =========================================================================

test('verify.mjs PASS case against recorded mainnet ven02 RPC fixtures on two independent endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-pass-'));
  try {
    const { document } = await collectJournals([
      { rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'ven02-synthetic.json' },
    ]);
    const { proofPath, hashPath } = writeTempProof(dir, document);

    const report = await verifyCut1Proof(proofPath, {
      offline: false,
      hashFilePath: hashPath,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch(),
    });

    assert.equal(report.status, 'PASS', JSON.stringify(report.checks.filter(c => c.status !== 'PASS'), null, 2));
    assert.equal(report.venues, 1);
    assert.equal(report.signatures, 10);
    assert.equal(report.checksPassed, report.checksTotal);
    assert.equal(report.rpc.requests, 24); // 2 statuses + 20 txs + 2 accounts
    assert.match(formatSummaryLine(report), /^CUT1-PROOF PASS venues=1 signatures=10 checks=\d+\/\d+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. verify.mjs failure classes against recorded RPC fixtures
// =========================================================================

test('verify.mjs FAIL: missing approval (threshold 2 on chain, only 1 approval recorded)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-missing-app-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const mutated = structuredClone(document);
    mutated.venues[0].approvals = [mutated.venues[0].approvals[0]]; // drop 2nd approval
    const { proofPath } = writeTempProof(dir, resignDoc(mutated), { writeHash: false });

    const report = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch(),
    });

    assert.equal(report.status, 'FAIL');
    assert.equal(report.checks.some(c => c.status === 'FAIL' && c.code === 'INSUFFICIENT_APPROVALS'), true);
    assert.match(formatSummaryLine(report), /^CUT1-PROOF FAIL venues=1 signatures=9 checks=\d+\/\d+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: same member approving twice (distinct tx sigs, same voter signer)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-same-member-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const mutated = structuredClone(document);
    const app2Sig = mutated.venues[0].approvals[1].signature;
    // Claim voter1 also signed approve2, and return an approve tx signed by voter1 under app2Sig
    mutated.venues[0].approvals[1].signer = REHEARSAL_SQUADRON.voter1;
    const dupVoterTx = structuredClone(TX_FIXTURES.openApprove1);
    dupVoterTx.transaction.signatures = [app2Sig];
    dupVoterTx.slot = ven02.steps['open-approve-2'].slot;

    const { proofPath } = writeTempProof(dir, resignDoc(mutated), { writeHash: false });
    const report = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ txOverride: { [app2Sig]: dupVoterTx } }),
    });

    assert.equal(report.status, 'FAIL');
    assert.equal(report.checks.some(c => c.status === 'FAIL' && c.code === 'DUPLICATE_APPROVER'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: wrong proposal index (approval targets proposal #2 PDA instead of #1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-prop-idx-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const app1Sig = document.venues[0].approvals[0].signature;
    // Substitute close-approve-1's message (which approves proposal #2 PDA) under open-approve-1's sig
    const wrongIdxTx = structuredClone(TX_FIXTURES.closeApprove1);
    wrongIdxTx.transaction.signatures = [app1Sig];
    wrongIdxTx.slot = ven02.steps['open-approve-1'].slot;

    const { proofPath } = writeTempProof(dir, document, { writeHash: false });
    const report = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ txOverride: { [app1Sig]: wrongIdxTx } }),
    });

    assert.equal(report.status, 'FAIL');
    assert.equal(report.checks.some(c => c.status === 'FAIL' && c.code === 'PROPOSAL_INDEX_MISMATCH'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: failed transaction on chain (non-null err)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-txerr-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const execSig = document.venues[0].execute.signature;
    const failedTx = structuredClone(TX_FIXTURES.openExecute);
    failedTx.slot = ven02.steps['open-execute'].slot;
    failedTx.meta.err = { InstructionError: [3, { Custom: 6000 }] };

    const { proofPath } = writeTempProof(dir, document, { writeHash: false });
    const report = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({
        statusOverride: { [execSig]: { slot: failedTx.slot, err: failedTx.meta.err, confirmationStatus: 'finalized' } },
        txOverride: { [execSig]: failedTx },
      }),
    });

    assert.equal(report.status, 'FAIL');
    assert.equal(report.checks.some(c => c.status === 'FAIL' && c.code === 'TX_FAILED'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: fill by a non-keeper (squadron member signing fill, and refund instead of fill)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-nonkeeper-'));
  try {
    // Subcase A: squadron member (voter1) masquerades as Jupiter keeper on account 0 / signer
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const mutated = structuredClone(document);
    const fillSig = mutated.venues[0].keeperFill.signature;
    mutated.venues[0].keeperFill.signer = REHEARSAL_SQUADRON.voter1;

    const fakeKeeperTx = structuredClone(TX_FIXTURES.openFill);
    fakeKeeperTx.slot = ven02OpenKeeper.slot;
    fakeKeeperTx.transaction.message.accountKeys[0] = REHEARSAL_SQUADRON.voter1;

    const { proofPath: pathA } = writeTempProof(dir, resignDoc(mutated), { writeHash: false });
    const reportA = await verifyCut1Proof(pathA, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ txOverride: { [fillSig]: fakeKeeperTx } }),
    });
    assert.equal(reportA.status, 'FAIL');
    assert.equal(reportA.checks.some(c => c.status === 'FAIL' && c.code === 'NON_KEEPER_FILL'), true);

    // Subcase B: real G-J1 unfillable refund transaction (closePositionRequest3, no increasePosition4)
    const j1RefundReceipt = readRepoJson(j1.requests.unfillable.keeperTransactions[0].transaction.path);
    const refundTx = structuredClone(j1RefundReceipt);
    refundTx.transaction.signatures = [fillSig];
    refundTx.slot = ven02OpenKeeper.slot;

    const { proofPath: pathB } = writeTempProof(dir, document, { writeHash: false });
    const reportB = await verifyCut1Proof(pathB, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ txOverride: { [fillSig]: refundTx } }),
    });
    assert.equal(reportB.status, 'FAIL');
    assert.equal(reportB.checks.some(c => c.status === 'FAIL' && ['KEEPER_FILL_REFUNDED', 'KEEPER_ORDER_MISMATCH'].includes(c.code)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: ledger mismatch (on-chain vault balance disagrees with recorded ledger, and tolerance exceeded)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-ledger-'));
  try {
    // Subcase A: recorded ledger.after.vaultUsdcRaw differs from on-chain post-balance in close keeper fill
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const mismatchDoc = structuredClone(document);
    mismatchDoc.ledger.after.vaultUsdcRaw = '24999999';
    mismatchDoc.ledger.delta.vaultUsdcRaw = '-1';
    const { proofPath: pathA } = writeTempProof(dir, resignDoc(mismatchDoc), { writeHash: false });

    const reportA = await verifyCut1Proof(pathA, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch(),
    });
    assert.equal(reportA.status, 'FAIL');
    assert.equal(reportA.checks.some(c => c.status === 'FAIL' && c.code === 'LEDGER_MISMATCH'), true);

    // Subcase B: actual loss (22774 raw USDC) exceeds stated tolerance (10000 raw USDC)
    const tightTolDoc = structuredClone(document);
    tightTolDoc.ledger.tolerance.maxUsdcLossRaw = '10000';
    const { proofPath: pathB } = writeTempProof(dir, resignDoc(tightTolDoc), { writeHash: false });

    const reportB = await verifyCut1Proof(pathB, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch(),
    });
    assert.equal(reportB.status, 'FAIL');
    assert.equal(reportB.checks.some(c => c.status === 'FAIL' && c.code === 'LEDGER_TOLERANCE_EXCEEDED'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs FAIL: two independent endpoints disagree on tx bytes or multisig state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-fail-disagree-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const { proofPath } = writeTempProof(dir, document, { writeHash: false });

    // Subcase A: Endpoint B returns a tampered postBalance on open-execute
    const execSig = document.venues[0].execute.signature;
    const tamperedExec = structuredClone(TX_FIXTURES.openExecute);
    tamperedExec.slot = ven02.steps['open-execute'].slot;
    tamperedExec.meta.postBalances[2] += 1;

    const reportA = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ endpointBTxOverride: { [execSig]: tamperedExec } }),
    });
    assert.equal(reportA.status, 'FAIL');
    assert.equal(reportA.checks.some(c => c.status === 'FAIL' && c.code === 'ENDPOINTS_DISAGREE'), true);

    // Subcase B: Endpoint B disagrees on Multisig threshold bytes
    const reportB = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({
        endpointBAccountOverride: {
          [REHEARSAL_SQUADRON.multisig]: buildRehearsalMultisigAccount({ threshold: 1 }),
        },
      }),
    });
    assert.equal(reportB.status, 'FAIL');
    assert.equal(reportB.checks.some(c => c.status === 'FAIL' && c.code === 'ENDPOINTS_DISAGREE'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. HTTP 429 backoff, request budget, hash tamper, Phoenix decoder & verify.mjs hook
// =========================================================================

test('verify.mjs retries on HTTP 429 and enforces maxRequests budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-429-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const { proofPath } = writeTempProof(dir, document, { writeHash: false });

    const okReport = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch({ fail429Count: 2 }),
      sleep: async () => {},
      maxRequests: 40,
    });
    assert.equal(okReport.status, 'PASS');
    assert.equal(okReport.rpc.retries, 2);

    const budgetReport = await verifyCut1Proof(proofPath, {
      offline: false,
      rpcPrimary: RPC_A,
      rpcSecondary: RPC_B,
      fetchImpl: makeMockRpcFetch(),
      maxRequests: 5,
    });
    assert.equal(budgetReport.status, 'FAIL');
    assert.equal(budgetReport.checks.some(c => c.status === 'FAIL' && c.code === 'REQUEST_BUDGET_EXCEEDED'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decode-tx decodes real Phoenix ven07 open/close mainnet receipts cleanly', () => {
  const openCreateTx = readRepoJson(ven07.steps['open-create'].transaction.path);
  const openApproveTx = readRepoJson(ven07.steps['open-approve'].transaction.path);
  const openExecuteTx = readRepoJson(ven07.steps['open-execute'].transaction.path);
  const closeCreateTx = readRepoJson(ven07.steps['close-create'].transaction.path);
  const closeExecuteTx = readRepoJson(ven07.steps['close-execute'].transaction.path);

  const openIdx = String(ven07.proposals.open.index);
  const closeIdx = String(ven07.proposals.close.index);

  const oc = verifyCreateTransaction(openCreateTx, {
    phase: 'open',
    multisig: ven07.multisig,
    vault: ven07.vault,
    vaultIndex: 0,
    proposalIndex: openIdx,
    signer: ven07.steps['open-create'].signer,
    venue: 'phoenix',
    venueProgramId: PHOENIX_ETERNAL_PROGRAM_ID,
    market: 'SOL',
    side: 'short',
    positionAccount: ven07.traderAccount,
  });
  assert.equal(oc.ok, true, oc.errors.join('; '));
  assert.equal(oc.decodedAction.venue, 'phoenix');
  assert.equal(oc.decodedAction.kind, 'perp.open');

  const oa = verifyApproveTransaction(openApproveTx, {
    multisig: ven07.multisig,
    proposalIndex: openIdx,
    signer: ven07.steps['open-approve'].signer,
  });
  assert.equal(oa.ok, true, oa.errors.join('; '));

  const oe = verifyExecuteTransaction(openExecuteTx, {
    multisig: ven07.multisig,
    vault: ven07.vault,
    proposalIndex: openIdx,
    signer: ven07.steps['open-execute'].signer,
    venue: 'phoenix',
    venueProgramId: PHOENIX_ETERNAL_PROGRAM_ID,
    positionAccount: ven07.traderAccount,
    expectedInnerInstructions: oc.innerInstructions,
  });
  assert.equal(oe.ok, true, oe.errors.join('; '));

  const cc = verifyCreateTransaction(closeCreateTx, {
    phase: 'close',
    multisig: ven07.multisig,
    vault: ven07.vault,
    vaultIndex: 0,
    proposalIndex: closeIdx,
    signer: ven07.steps['close-create'].signer,
    venue: 'phoenix',
    venueProgramId: PHOENIX_ETERNAL_PROGRAM_ID,
    market: 'SOL',
    side: 'short',
    positionAccount: ven07.traderAccount,
  });
  assert.equal(cc.ok, true, cc.errors.join('; '));
  assert.equal(cc.decodedAction.kind, 'perp.close');

  const ce = verifyExecuteTransaction(closeExecuteTx, {
    multisig: ven07.multisig,
    vault: ven07.vault,
    proposalIndex: closeIdx,
    signer: ven07.steps['close-execute'].signer,
    venue: 'phoenix',
    venueProgramId: PHOENIX_ETERNAL_PROGRAM_ID,
    positionAccount: ven07.traderAccount,
    expectedInnerInstructions: cc.innerInstructions,
  });
  assert.equal(ce.ok, true, ce.errors.join('; '));
});

test('verifyCut1 hook for scripts/verify.mjs: passes when absent, checks full schema & recorded hash once present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-hook-'));
  try {
    // 1. Absent -> "not recorded yet" (PASS)
    const absent = await verifyCut1({ proofDirectory: dir, offline: true });
    assert.equal(absent.status, 'not recorded yet');

    // 2. Present + matching companion hash -> PASS
    const cut1Dir = join(dir, 'cut1');
    mkdirSync(cut1Dir, { recursive: true });
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const { proofPath } = writeTempProof(cut1Dir, document, { writeHash: true });
    const ok = await verifyCut1({ proofDirectory: dir, offline: true });
    assert.equal(ok.status, 'PASS');
    assert.equal(ok.venues, 1);
    assert.equal(ok.signatures, 10);

    // 3. Tamper file after hash recorded -> FAIL (throws)
    writeFileSync(proofPath, `${readFileSync(proofPath, 'utf8')} `, 'utf8');
    await assert.rejects(() => verifyCut1({ proofDirectory: dir, offline: true }), /CUT1-PROOF FAIL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify.mjs CLI emits exact single summary line and JSON report with proper exit codes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa04-cli-'));
  try {
    const { document } = await collectJournals([{ rawText: JSON.stringify(buildSyntheticVen02Journal()), displayPath: 'j.json' }]);
    const { proofPath, hashPath } = writeTempProof(dir, document, { writeHash: true });
    const reportOut = join(dir, 'report.json');
    const cli = join(HERE, 'verify.mjs');

    const runCli = (args) => new Promise(resolvePromise => {
      execFile(process.execPath, [cli, ...args], { timeout: 20_000 }, (err, stdout, stderr) => {
        resolvePromise({ code: err?.code ?? 0, stdout, stderr });
      });
    });

    const good = await runCli([proofPath, '--offline', '--hash-file', hashPath, '--report', reportOut]);
    assert.equal(good.code, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /^CUT1-PROOF PASS venues=1 signatures=10 checks=\d+\/\d+\n$/);
    const saved = JSON.parse(readFileSync(reportOut, 'utf8'));
    assert.equal(saved.status, 'PASS');
    assert.equal(saved.signatures, 10);

    // Tamper hash -> exit 1 and CUT1-PROOF FAIL
    writeFileSync(hashPath, `${'0'.repeat(64)}  signatures.json\n`, 'utf8');
    const bad = await runCli([proofPath, '--offline', '--hash-file', hashPath, '--report', reportOut]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /^CUT1-PROOF FAIL venues=1 signatures=10 checks=\d+\/\d+\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decode-tx decodes real Percolator ven04 bilateral open/close mainnet receipts cleanly', () => {
  const openCreateTx = readRepoJson(ven04.steps['vt-open-create'].transaction.path);
  const openApproveTx = readRepoJson(ven04.steps['vt-open-approve'].transaction.path);
  const openExecuteTx = readRepoJson(ven04.steps['vt-open-execute'].transaction.path);
  const closeCreateTx = readRepoJson(ven04.steps['vt-close-create'].transaction.path);
  const closeExecuteTx = readRepoJson(ven04.steps['vt-close-execute'].transaction.path);

  const openIdx = String(ven04.steps['vt-open-create'].squads.transactionIndex);
  const closeIdx = String(ven04.steps['vt-close-create'].squads.transactionIndex);

  const oc = verifyCreateTransaction(openCreateTx, {
    phase: 'open',
    multisig: ven04.rig.r1Multisig,
    vault: ven04.rig.r1Vault,
    vaultIndex: 0,
    proposalIndex: openIdx,
    signer: ven04.steps['vt-open-create'].signer,
    venue: 'percolator',
    venueProgramId: PERCOLATOR_PROGRAM_ID,
    market: 'BTC',
    side: 'short',
    positionAccount: ven04.portfolios.vaultPortfolio,
  });
  assert.equal(oc.ok, true, oc.errors.join('; '));
  assert.equal(oc.decodedAction.venue, 'percolator');
  assert.equal(oc.decodedAction.kind, 'perp.open');

  const oa = verifyApproveTransaction(openApproveTx, {
    multisig: ven04.rig.r1Multisig,
    proposalIndex: openIdx,
    signer: ven04.steps['vt-open-approve'].signer,
  });
  assert.equal(oa.ok, true, oa.errors.join('; '));

  const oe = verifyExecuteTransaction(openExecuteTx, {
    multisig: ven04.rig.r1Multisig,
    vault: ven04.rig.r1Vault,
    proposalIndex: openIdx,
    signer: ven04.steps['vt-open-execute'].signer,
    venue: 'percolator',
    venueProgramId: PERCOLATOR_PROGRAM_ID,
    positionAccount: ven04.portfolios.vaultPortfolio,
    expectedInnerInstructions: oc.innerInstructions,
  });
  assert.equal(oe.ok, true, oe.errors.join('; '));

  const cc = verifyCreateTransaction(closeCreateTx, {
    phase: 'close',
    multisig: ven04.rig.r1Multisig,
    vault: ven04.rig.r1Vault,
    vaultIndex: 0,
    proposalIndex: closeIdx,
    signer: ven04.steps['vt-close-create'].signer,
    venue: 'percolator',
    venueProgramId: PERCOLATOR_PROGRAM_ID,
    market: 'BTC',
    side: 'short',
    positionAccount: ven04.portfolios.vaultPortfolio,
  });
  assert.equal(cc.ok, true, cc.errors.join('; '));
  assert.equal(cc.decodedAction.kind, 'perp.close');

  const ce = verifyExecuteTransaction(closeExecuteTx, {
    multisig: ven04.rig.r1Multisig,
    vault: ven04.rig.r1Vault,
    proposalIndex: closeIdx,
    signer: ven04.steps['vt-close-execute'].signer,
    venue: 'percolator',
    venueProgramId: PERCOLATOR_PROGRAM_ID,
    positionAccount: ven04.portfolios.vaultPortfolio,
    expectedInnerInstructions: cc.innerInstructions,
  });
  assert.equal(ce.ok, true, ce.errors.join('; '));
});

test('collect.mjs CLI and multi-journal (Jupiter + Phoenix sync) collection succeed and validate schema file', async () => {
  const schema = JSON.parse(readFileSync(join(HERE, 'signatures.schema.json'), 'utf8'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.ok(schema.required.includes('venues'));

  const dir = mkdtempSync(join(tmpdir(), 'qa04-multi-'));
  try {
    const jupJournal = buildSyntheticVen02Journal();
    // Build a second sync-venue journal (Phoenix) with distinct real ven07 signatures on the rehearsal squadron
    const now = '2026-12-04T23:50:00.000Z';
    const phxJournal = buildSyntheticVen02Journal({
      venue: 'phoenix',
      runs: [
        {
          runIndex: 1,
          status: 'completed',
          openProposalIndex: '3',
          closeProposalIndex: '4',
          positionAccount: ven07.traderAccount,
          preflight: {
            balances: { vaultLamports: '498252480', vaultUsdcRaw: '24977226', slots: [477564000], observedAt: now },
            transactionIndex: '2',
            openPositions: 0,
            endpoints: [RPC_A, RPC_B],
            verifiedAt: now,
          },
          postflight: {
            balances: { vaultLamports: '498252480', vaultUsdcRaw: '24975721', slots: [477564700], observedAt: now },
            spendDelta: {
              totalLamportsOutflow: '0',
              vaultLamportsOutflow: '0',
              vaultUsdcOutflowRaw: '1505',
              member1LamportsOutflow: '0',
              member2LamportsOutflow: '0',
              rentPayerLamportsOutflow: '0',
            },
            openPositions: 0,
            endpoints: [RPC_A, RPC_B],
            verifiedAt: now,
          },
          steps: {
            'run1.open.create': { step: 'run1.open.create', status: 'confirmed', proposalIndex: '3', signature: ven07.steps['open-create'].signature, slot: 477564100, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
            'run1.open.approve1': { step: 'run1.open.approve1', status: 'skipped_bundled', proposalIndex: '3', signature: ven07.steps['open-create'].signature, slot: 477564100, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
            'run1.open.approve2': { step: 'run1.open.approve2', status: 'confirmed', proposalIndex: '3', signature: ven07.steps['open-approve'].signature, slot: 477564110, signer: REHEARSAL_SQUADRON.voter2, startedAt: now, updatedAt: now },
            'run1.open.execute': { step: 'run1.open.execute', status: 'confirmed', proposalIndex: '3', signature: ven07.steps['open-execute'].signature, slot: 477564200, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
            'run1.close.create': { step: 'run1.close.create', status: 'confirmed', proposalIndex: '4', signature: ven07.steps['close-create'].signature, slot: 477564300, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
            'run1.close.approve1': { step: 'run1.close.approve1', status: 'skipped_bundled', proposalIndex: '4', signature: ven07.steps['close-create'].signature, slot: 477564300, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
            'run1.close.approve2': { step: 'run1.close.approve2', status: 'confirmed', proposalIndex: '4', signature: ven07.steps['close-approve'].signature, slot: 477564310, signer: REHEARSAL_SQUADRON.voter2, startedAt: now, updatedAt: now },
            'run1.close.execute': { step: 'run1.close.execute', status: 'confirmed', proposalIndex: '4', signature: ven07.steps['close-execute'].signature, slot: 477564400, signer: REHEARSAL_SQUADRON.voter1, startedAt: now, updatedAt: now },
          },
        },
      ],
    });

    const jupPath = join(dir, 'jup.json');
    const phxPath = join(dir, 'phx.json');
    const outPath = join(dir, 'signatures.json');
    const hashPath = join(dir, 'signatures.sha256');
    writeFileSync(jupPath, `${JSON.stringify(jupJournal, null, 2)}\n`, 'utf8');
    writeFileSync(phxPath, `${JSON.stringify(phxJournal, null, 2)}\n`, 'utf8');

    const cliRes = await new Promise(resolvePromise => {
      execFile(
        process.execPath,
        [join(HERE, 'collect.mjs'), '--journal', jupPath, '--journal', phxPath, '--out', outPath, '--hash-file', hashPath],
        { timeout: 20_000 },
        (err, stdout, stderr) => resolvePromise({ code: err?.code ?? 0, stdout, stderr }),
      );
    });
    assert.equal(cliRes.code, 0, cliRes.stdout + cliRes.stderr);
    assert.match(cliRes.stdout, /^CUT1-COLLECT PASS venues=2 signatures=16 sha=[a-f0-9]{64} /);

    const offlineReport = await verifyCut1Proof(outPath, { offline: true, hashFilePath: hashPath });
    assert.equal(offlineReport.status, 'PASS', JSON.stringify(offlineReport.checks.filter(c => c.status !== 'PASS')));
    assert.equal(offlineReport.venues, 2);
    assert.equal(offlineReport.signatures, 16);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
