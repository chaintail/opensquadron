#!/usr/bin/env node
/**
 * Collects one or more Cut 1 driver journals into `proof/cut1/signatures.json`
 * (conforming to `tools/proof/cut1/signatures.schema.json`).
 *
 * Refuses any journal with:
 * - raw duplicate JSON keys or duplicate run/step records,
 * - incomplete/failed status or missing required steps,
 * - a signature appearing in two roles (within or across journals),
 * - duplicate approver keys or insufficient approvals,
 * - mismatched squadron metadata or missing required step fields.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VenueIdSchema } from '@opensquadron/contracts';
import { associatedTokenAddress, TOKEN_PROGRAM } from '@opensquadron/solana';
import { SQUADS_PROGRAM_ID, vaultPda } from '@opensquadron/txcheck';
import {
  computeContentSha256,
  createDualRpcClient,
  DEFAULT_LEDGER_TOLERANCE,
  DEFAULT_PUBLIC_ENDPOINTS,
  isPlainObject,
  isValidAddress,
  isValidSignature,
  isValidU64,
  LEDGER_BASIS,
  listAllSignatureRecords,
  parseJsonStrict,
  PROOF_FORMAT,
  REHEARSAL_SQUADRON,
  sha256Hex,
  TOOL_VERSION,
  USDC_MINT,
  validateOfflineConsistency,
  validateProofSchema,
  VENUE_DEFAULT_MARKET,
  VENUE_PROGRAMS,
  VENUE_SETTLE_MODE,
} from './common.mjs';
import { extractRpcTxView } from './decode-tx.mjs';

export class CollectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CollectError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new CollectError(code, message);
}

/**
 * Normalizes a run's `steps` field (either a keyed object like `WEB-14`'s `IntegrationJournal`
 * or an ordered array of step entries) into a Map<canonicalStepName, step>, rejecting duplicates.
 */
function normalizeRunSteps(run, runIndex, sourceLabel) {
  const map = new Map();
  const prefix = `run${runIndex}.`;
  const stripPrefix = (rawKey) => (rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : rawKey);

  const insert = (rawKey, stepObj) => {
    if (!isPlainObject(stepObj)) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: step "${rawKey}" must be an object`);
    }
    const keyFromField = typeof stepObj.step === 'string' ? stripPrefix(stepObj.step) : null;
    const canonical = stripPrefix(rawKey);
    if (keyFromField && keyFromField !== canonical) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: step key "${rawKey}" disagrees with step.step "${stepObj.step}"`);
    }
    if (map.has(canonical)) {
      fail('DUPLICATE_STEP', `${sourceLabel}: duplicated step "${canonical}" in run ${runIndex}`);
    }
    map.set(canonical, stepObj);
  };

  if (Array.isArray(run.steps)) {
    for (const item of run.steps) {
      if (!isPlainObject(item) || typeof item.step !== 'string' || item.step.trim().length === 0) {
        fail('JOURNAL_CORRUPT', `${sourceLabel}: array step entry missing valid "step" name`);
      }
      insert(item.step, item);
    }
  } else if (isPlainObject(run.steps)) {
    for (const [key, value] of Object.entries(run.steps)) {
      insert(key, value);
    }
  } else {
    fail('JOURNAL_CORRUPT', `${sourceLabel}: run ${runIndex} is missing steps`);
  }
  return map;
}

function selectRun(journal, requestedRunIndex, sourceLabel) {
  if (!Array.isArray(journal.runs) || journal.runs.length === 0) {
    fail('MISSING_STEP', `${sourceLabel}: journal contains no runs`);
  }
  const seenRunIndexes = new Set();
  for (const r of journal.runs) {
    if (!isPlainObject(r) || !Number.isInteger(r.runIndex) || r.runIndex < 1) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: invalid runIndex in runs array`);
    }
    if (seenRunIndexes.has(r.runIndex)) {
      fail('DUPLICATE_STEP', `${sourceLabel}: duplicated runIndex ${r.runIndex}`);
    }
    seenRunIndexes.add(r.runIndex);
  }

  let selected;
  if (requestedRunIndex !== undefined && requestedRunIndex !== null) {
    selected = journal.runs.find(r => r.runIndex === requestedRunIndex);
    if (!selected) fail('MISSING_STEP', `${sourceLabel}: requested run ${requestedRunIndex} not found`);
  } else {
    const completed = journal.runs.filter(r => r.status === 'completed');
    if (completed.length === 0) {
      fail('INCOMPLETE_JOURNAL', `${sourceLabel}: no completed run in journal`);
    }
    selected = completed.sort((a, b) => a.runIndex - b.runIndex).at(-1);
  }
  if (selected.status !== 'completed') {
    fail('INCOMPLETE_JOURNAL', `${sourceLabel}: run ${selected.runIndex} has status "${selected.status}", expected "completed"`);
  }
  return selected;
}

function normalizeBalanceSnapshot(raw, label, sourceLabel) {
  if (!isPlainObject(raw)) {
    fail('MISSING_STEP', `${sourceLabel}: missing ${label} balance snapshot`);
  }
  if (!isValidU64(raw.vaultLamports) || !isValidU64(raw.vaultUsdcRaw)) {
    fail('JOURNAL_CORRUPT', `${sourceLabel}: invalid ${label} vault balances`);
  }
  const slots = Array.isArray(raw.slots) && raw.slots.every(s => Number.isSafeInteger(s) && s >= 0) ? raw.slots : [];
  const observedAt = typeof raw.observedAt === 'string' && raw.observedAt.includes('T')
    ? raw.observedAt
    : new Date().toISOString();
  return {
    vaultLamports: raw.vaultLamports,
    vaultUsdcRaw: raw.vaultUsdcRaw,
    ...(raw.member1Lamports !== undefined && isValidU64(raw.member1Lamports) ? { member1Lamports: raw.member1Lamports } : {}),
    ...(raw.member2Lamports !== undefined && isValidU64(raw.member2Lamports) ? { member2Lamports: raw.member2Lamports } : {}),
    ...(raw.rentPayerAddress !== undefined && isValidAddress(raw.rentPayerAddress) ? { rentPayerAddress: raw.rentPayerAddress } : {}),
    ...(raw.rentPayerLamports !== undefined && isValidU64(raw.rentPayerLamports) ? { rentPayerLamports: raw.rentPayerLamports } : {}),
    slots,
    observedAt,
  };
}

async function resolveMissingKeeperMeta(step, roleName, rpcClient, sourceLabel) {
  let slot = step.slot;
  let signer = step.signer;
  if (Number.isSafeInteger(slot) && slot >= 0 && isValidAddress(signer)) {
    return { slot, signer };
  }
  if (!rpcClient) {
    fail(
      'MISSING_STEP_METADATA',
      `${sourceLabel}: ${roleName} is missing finalized slot or signer; pass --resolve-rpc to resolve from two independent RPC endpoints`,
    );
  }
  const [status] = await rpcClient.getSignatureStatusesVerified([step.signature]);
  if (!status || status.confirmationStatus !== 'finalized' || status.err !== null) {
    fail('KEEPER_UNFINALIZED', `${sourceLabel}: ${roleName} signature ${step.signature} is not finalized/successful on chain`);
  }
  const tx = await rpcClient.getTransactionVerified(step.signature);
  if (!tx) {
    fail('KEEPER_UNAVAILABLE', `${sourceLabel}: ${roleName} transaction ${step.signature} unavailable on RPC`);
  }
  const view = extractRpcTxView(tx);
  const resolvedSigner = view.signers[0];
  if (!isValidAddress(resolvedSigner) || !Number.isSafeInteger(view.slot)) {
    fail('KEEPER_MALFORMED', `${sourceLabel}: could not resolve signer/slot for ${roleName} (${step.signature})`);
  }
  return { slot: view.slot, signer: resolvedSigner };
}

function buildSigRecord(step, { role, programId, proposalIndex, label, bundledApprove }, sourceLabel) {
  if (!step) fail('MISSING_STEP', `${sourceLabel}: missing required step for role ${role}`);
  if (step.status !== 'confirmed') {
    fail('MISSING_STEP', `${sourceLabel}: step ${role} has status "${step.status}", expected "confirmed"`);
  }
  if (!isValidSignature(step.signature)) {
    fail('MISSING_STEP', `${sourceLabel}: step ${role} has missing or invalid 64-byte base58 signature`);
  }
  if (!Number.isSafeInteger(step.slot) || step.slot < 0) {
    fail('MISSING_STEP_METADATA', `${sourceLabel}: step ${role} is missing valid integer slot`);
  }
  if (!isValidAddress(step.signer)) {
    fail('MISSING_STEP_METADATA', `${sourceLabel}: step ${role} is missing valid signer address`);
  }
  return {
    signature: step.signature,
    slot: step.slot,
    role,
    signer: step.signer,
    programId,
    expectedError: null,
    ...(proposalIndex ? { proposalIndex } : {}),
    ...(label ? { label } : {}),
    ...(bundledApprove ? { bundledApprove: true } : {}),
  };
}

function collectPhaseApprovals(steps, prefix, createStep, proposalIndex, threshold, sourceLabel) {
  // Collect approve1, approve2, ... approveN in numeric order
  const approveKeys = [...steps.keys()]
    .filter(k => new RegExp(`^${prefix}\\.approve\\d+$`).test(k))
    .sort((a, b) => Number(a.slice(prefix.length + 8)) - Number(b.slice(prefix.length + 8)));

  if (approveKeys.length === 0) {
    fail('MISSING_STEP', `${sourceLabel}: missing approval steps (${prefix}.approve1, ${prefix}.approve2)`);
  }

  let bundledApprove = false;
  const approvalRecords = [];
  const approverSigners = new Set();

  for (let i = 0; i < approveKeys.length; i++) {
    const key = approveKeys[i];
    const num = Number(key.slice(prefix.length + 8));
    const step = steps.get(key);

    if (step.status === 'skipped_bundled') {
      if (num !== 1) {
        fail('BUNDLED_APPROVE_INVALID', `${sourceLabel}: only ${prefix}.approve1 may have status "skipped_bundled" (got ${key})`);
      }
      if (step.signature !== createStep.signature || step.signer !== createStep.signer) {
        fail(
          'BUNDLED_APPROVE_INVALID',
          `${sourceLabel}: ${key} is skipped_bundled but its signature/signer does not match ${prefix}.create`,
        );
      }
      if (step.proposalIndex !== undefined && step.proposalIndex !== proposalIndex) {
        fail('BUNDLED_APPROVE_INVALID', `${sourceLabel}: ${key} proposalIndex ${step.proposalIndex} != ${proposalIndex}`);
      }
      bundledApprove = true;
      approverSigners.add(createStep.signer);
      continue;
    }

    if (step.status !== 'confirmed') {
      fail('MISSING_STEP', `${sourceLabel}: ${key} has status "${step.status}", expected "confirmed"`);
    }
    if (step.signature === createStep.signature) {
      fail(
        'DUPLICATE_SIGNATURE_ROLE',
        `${sourceLabel}: ${key} reuses ${prefix}.create signature ${step.signature} with status "confirmed" (not skipped_bundled)`,
      );
    }

    const rec = buildSigRecord(
      step,
      {
        role: `${prefix}.approve`,
        programId: SQUADS_PROGRAM_ID,
        proposalIndex,
        label: `${prefix === 'open' ? 'Open' : 'Close'} approve ${num}`,
      },
      sourceLabel,
    );
    if (approverSigners.has(rec.signer)) {
      fail('DUPLICATE_APPROVER', `${sourceLabel}: duplicate approver ${rec.signer} in ${prefix} approvals`);
    }
    approverSigners.add(rec.signer);
    approvalRecords.push(rec);
  }

  const totalApprovers = approverSigners.size;
  if (totalApprovers < threshold) {
    fail(
      'MISSING_STEP',
      `${sourceLabel}: ${prefix} has only ${totalApprovers} distinct approval(s), threshold requires ${threshold}`,
    );
  }
  if (approvalRecords.length === 0) {
    fail('MISSING_STEP', `${sourceLabel}: ${prefix} must have at least one explicit approval record`);
  }

  return { bundledApprove, approvalRecords };
}

/**
 * Turns one or more driver journal inputs into a validated Cut 1 proof document.
 * Pure & offline unless `resolveRpc: true` is passed to fill missing keeper fill slot/signer.
 */
export async function collectJournals(inputs, options = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    fail('NO_JOURNALS', 'At least one driver journal file is required');
  }

  const rpcClient = options.resolveRpc
    ? (options.rpcClient ?? createDualRpcClient(
      [options.rpcPrimary ?? DEFAULT_PUBLIC_ENDPOINTS[0], options.rpcSecondary ?? DEFAULT_PUBLIC_ENDPOINTS[1]],
      { fetchImpl: options.fetchImpl, maxRequests: options.maxRequests ?? 40 },
    ))
    : null;

  let squadron = null;
  const journalMeta = [];
  const venueProofs = [];
  const seenVenues = new Set();
  const seenSignatures = new Map(); // sig -> role tag

  const registerSignature = (rec, venueName, phaseLabel) => {
    const tag = `${venueName}:${phaseLabel}:${rec.role}`;
    if (seenSignatures.has(rec.signature)) {
      fail(
        'DUPLICATE_SIGNATURE_ROLE',
        `Signature ${rec.signature} appears in two roles: ${seenSignatures.get(rec.signature)} and ${tag}`,
      );
    }
    seenSignatures.set(rec.signature, tag);
  };

  for (const entry of inputs) {
    const rawText = typeof entry.rawText === 'string' ? entry.rawText : readFileSync(entry.path, 'utf8');
    const sourceLabel = entry.displayPath ?? basename(entry.path ?? 'journal.json');
    const journalHash = sha256Hex(Buffer.from(rawText, 'utf8'));

    let journal;
    try {
      journal = parseJsonStrict(rawText, sourceLabel);
    } catch (e) {
      fail(e.code === 'DUPLICATE_KEY' ? 'DUPLICATE_STEP' : 'JOURNAL_CORRUPT', e.message);
    }
    if (!isPlainObject(journal)) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: root must be a JSON object`);
    }
    if (journal.mode !== 'live') {
      fail('INCOMPLETE_JOURNAL', `${sourceLabel}: journal mode is "${String(journal.mode)}", expected "live"`);
    }
    if (journal.status !== 'completed') {
      fail('INCOMPLETE_JOURNAL', `${sourceLabel}: journal status is "${String(journal.status)}", expected "completed"`);
    }
    if (!isValidAddress(journal.multisig) || !isValidAddress(journal.vault)) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: invalid multisig or vault address`);
    }

    const vaultIndex = Number.isInteger(journal.vaultIndex) ? journal.vaultIndex : REHEARSAL_SQUADRON.vaultIndex;
    const derivedVault = vaultPda(journal.multisig, vaultIndex);
    if (derivedVault !== journal.vault) {
      fail('SQUADRON_MISMATCH', `${sourceLabel}: vault ${journal.vault} != derived vault PDA ${derivedVault}`);
    }
    const vaultUsdcAta = associatedTokenAddress(derivedVault, USDC_MINT, TOKEN_PROGRAM);
    const threshold = Number.isInteger(journal.threshold) && journal.threshold >= 1
      ? journal.threshold
      : (options.threshold ?? REHEARSAL_SQUADRON.threshold);
    const timeLockSec = Number.isInteger(journal.timeLockSec) && journal.timeLockSec >= 0
      ? journal.timeLockSec
      : (options.timeLockSec ?? REHEARSAL_SQUADRON.timeLockSec);

    if (squadron === null) {
      squadron = { multisig: journal.multisig, vault: journal.vault, vaultIndex, vaultUsdcAta, threshold, timeLockSec };
    } else if (squadron.multisig !== journal.multisig || squadron.vault !== journal.vault || squadron.vaultIndex !== vaultIndex) {
      fail('SQUADRON_MISMATCH', `${sourceLabel}: journal squadron ${journal.multisig} differs from ${squadron.multisig}`);
    }

    const venue = entry.venue ?? journal.venue ?? options.venue ?? 'jupiter';
    if (!VenueIdSchema.safeParse(venue).success) {
      fail('JOURNAL_CORRUPT', `${sourceLabel}: unsupported venue "${String(venue)}"`);
    }
    if (seenVenues.has(venue)) {
      fail('DUPLICATE_STEP', `${sourceLabel}: duplicate journal for venue "${venue}"`);
    }
    seenVenues.add(venue);

    const run = selectRun(journal, entry.runIndex ?? options.runIndex, sourceLabel);
    const steps = normalizeRunSteps(run, run.runIndex, sourceLabel);

    const openProposalIndex = run.openProposalIndex ?? steps.get('open.create')?.proposalIndex;
    const closeProposalIndex = run.closeProposalIndex ?? steps.get('close.create')?.proposalIndex;
    const positionAccount = run.positionAccount ?? journal.positionAccount;

    if (!isValidU64(openProposalIndex)) fail('MISSING_STEP', `${sourceLabel}: missing openProposalIndex`);
    if (!isValidU64(closeProposalIndex)) fail('MISSING_STEP', `${sourceLabel}: missing closeProposalIndex`);
    if (!isValidAddress(positionAccount)) fail('MISSING_STEP', `${sourceLabel}: missing valid positionAccount`);

    const settle = VENUE_SETTLE_MODE[venue];
    const venueProgramId = VENUE_PROGRAMS[venue];
    const market = entry.market ?? run.market ?? journal.market ?? options.market ?? VENUE_DEFAULT_MARKET[venue];
    const side = entry.side ?? run.side ?? journal.side ?? options.side ?? 'short';

    // Open lifecycle
    const openCreateStep = steps.get('open.create');
    if (!openCreateStep) fail('MISSING_STEP', `${sourceLabel}: missing open.create step`);
    const openApps = collectPhaseApprovals(steps, 'open', openCreateStep, openProposalIndex, threshold, sourceLabel);
    const openCreate = buildSigRecord(
      openCreateStep,
      {
        role: 'open.create',
        programId: SQUADS_PROGRAM_ID,
        proposalIndex: openProposalIndex,
        label: 'Open create',
        bundledApprove: openApps.bundledApprove,
      },
      sourceLabel,
    );
    const openExecute = buildSigRecord(
      steps.get('open.execute'),
      { role: 'open.execute', programId: SQUADS_PROGRAM_ID, proposalIndex: openProposalIndex, label: 'Open execute' },
      sourceLabel,
    );

    let openKeeperFill = null;
    if (settle === 'keeper') {
      const fillStep = steps.get('open.fill');
      if (!fillStep || fillStep.status !== 'confirmed' || !isValidSignature(fillStep.signature)) {
        fail('MISSING_STEP', `${sourceLabel}: missing confirmed open.fill keeper signature`);
      }
      const resolved = await resolveMissingKeeperMeta(fillStep, 'open.fill', rpcClient, sourceLabel);
      openKeeperFill = {
        signature: fillStep.signature,
        slot: resolved.slot,
        role: 'open.keeperFill',
        signer: resolved.signer,
        programId: venueProgramId,
        expectedError: null,
        proposalIndex: openProposalIndex,
        label: 'Open keeper fill',
      };
    }

    // Close lifecycle
    const closeCreateStep = steps.get('close.create');
    if (!closeCreateStep) fail('MISSING_STEP', `${sourceLabel}: missing close.create step`);
    const closeApps = collectPhaseApprovals(steps, 'close', closeCreateStep, closeProposalIndex, threshold, sourceLabel);
    const closeCreate = buildSigRecord(
      closeCreateStep,
      {
        role: 'close.create',
        programId: SQUADS_PROGRAM_ID,
        proposalIndex: closeProposalIndex,
        label: 'Close create',
        bundledApprove: closeApps.bundledApprove,
      },
      sourceLabel,
    );
    const closeExecute = buildSigRecord(
      steps.get('close.execute'),
      { role: 'close.execute', programId: SQUADS_PROGRAM_ID, proposalIndex: closeProposalIndex, label: 'Close execute' },
      sourceLabel,
    );

    let closeKeeperFill = null;
    if (settle === 'keeper') {
      const fillStep = steps.get('close.fill');
      if (!fillStep || fillStep.status !== 'confirmed' || !isValidSignature(fillStep.signature)) {
        fail('MISSING_STEP', `${sourceLabel}: missing confirmed close.fill keeper signature`);
      }
      const resolved = await resolveMissingKeeperMeta(fillStep, 'close.fill', rpcClient, sourceLabel);
      closeKeeperFill = {
        signature: fillStep.signature,
        slot: resolved.slot,
        role: 'close.keeperFill',
        signer: resolved.signer,
        programId: venueProgramId,
        expectedError: null,
        proposalIndex: closeProposalIndex,
        label: 'Close keeper fill',
      };
    }

    // Check every signature in this venue is globally unique across roles
    registerSignature(openCreate, venue, 'open');
    for (const a of openApps.approvalRecords) registerSignature(a, venue, 'open');
    registerSignature(openExecute, venue, 'open');
    if (openKeeperFill) registerSignature(openKeeperFill, venue, 'open');
    registerSignature(closeCreate, venue, 'close');
    for (const a of closeApps.approvalRecords) registerSignature(a, venue, 'close');
    registerSignature(closeExecute, venue, 'close');
    if (closeKeeperFill) registerSignature(closeKeeperFill, venue, 'close');

    const beforeSnap = normalizeBalanceSnapshot(run.preflight?.balances, 'preflight', sourceLabel);
    const afterSnap = normalizeBalanceSnapshot(run.postflight?.balances, 'postflight', sourceLabel);

    const venueEntry = {
      venue,
      settle,
      programId: venueProgramId,
      market,
      side,
      positionAccount,
      openProposalIndex,
      closeProposalIndex,
      ...(run.expectedOpenSizeUsd ? { expectedOpenSizeUsd: run.expectedOpenSizeUsd } : {}),
      ...(run.expectedOpenSizeBase ? { expectedOpenSizeBase: run.expectedOpenSizeBase } : {}),
      ...(run.expectedCollateralUsdc ? { expectedCollateralUsdc: run.expectedCollateralUsdc } : {}),
      create: openCreate,
      approvals: openApps.approvalRecords,
      execute: openExecute,
      keeperFill: openKeeperFill,
      close: {
        create: closeCreate,
        approvals: closeApps.approvalRecords,
        execute: closeExecute,
        keeperFill: closeKeeperFill,
      },
      ledger: {
        before: beforeSnap,
        after: afterSnap,
      },
    };
    venueProofs.push(venueEntry);

    journalMeta.push({
      path: sourceLabel,
      sha256: journalHash,
      format: typeof journal.format === 'string' && journal.format ? journal.format : 'opensquadron-web-int-cut1-v1',
      runIndex: run.runIndex,
      venue,
    });
  }

  // Overall ledger before = first venue's preflight; after = last venue's postflight (ordered by open.create.slot)
  const orderedBySlot = [...venueProofs].sort((a, b) => a.create.slot - b.create.slot);
  const overallBefore = orderedBySlot[0].ledger.before;
  const overallAfter = orderedBySlot.at(-1).ledger.after;
  const solDelta = (BigInt(overallAfter.vaultLamports) - BigInt(overallBefore.vaultLamports)).toString();
  const usdcDelta = (BigInt(overallAfter.vaultUsdcRaw) - BigInt(overallBefore.vaultUsdcRaw)).toString();

  const tolerance = {
    maxSolLossLamports: options.maxSolLossLamports ?? DEFAULT_LEDGER_TOLERANCE.maxSolLossLamports,
    maxUsdcLossRaw: options.maxUsdcLossRaw ?? DEFAULT_LEDGER_TOLERANCE.maxUsdcLossRaw,
    ...(options.expectedVaultSolDeltaLamports !== undefined ? { expectedVaultSolDeltaLamports: options.expectedVaultSolDeltaLamports } : {}),
    ...(options.expectedVaultUsdcDeltaRaw !== undefined ? { expectedVaultUsdcDeltaRaw: options.expectedVaultUsdcDeltaRaw } : {}),
  };

  const docWithoutHash = {
    format: PROOF_FORMAT,
    toolVersion: TOOL_VERSION,
    collectedAt: options.collectedAt ?? new Date().toISOString(),
    squadron,
    journals: journalMeta,
    ledger: {
      basis: LEDGER_BASIS,
      tolerance,
      before: overallBefore,
      after: overallAfter,
      delta: {
        vaultLamports: solDelta,
        vaultUsdcRaw: usdcDelta,
      },
    },
    venues: venueProofs,
  };

  const doc = {
    ...docWithoutHash,
    contentSha256: computeContentSha256(docWithoutHash),
  };

  const schemaErrors = validateProofSchema(doc);
  if (schemaErrors.length > 0) {
    fail('SCHEMA_INVALID', `Collected document failed schema validation: ${schemaErrors[0].path}: ${schemaErrors[0].message}`);
  }
  const consistency = validateOfflineConsistency(doc);
  const failedConsistency = consistency.filter(c => c.status !== 'PASS');
  if (failedConsistency.length > 0) {
    fail(failedConsistency[0].code ?? 'CONSISTENCY_FAILED', `Collected document failed consistency check ${failedConsistency[0].name}: ${failedConsistency[0].detail}`);
  }

  return {
    document: doc,
    signatureCount: listAllSignatureRecords(doc).length,
    rpcStats: rpcClient ? rpcClient.stats() : null,
  };
}

export function writeProofAtomic(outPath, document, hashFilePath = null) {
  const bytes = `${JSON.stringify(document, null, 2)}\n`;
  const fileSha256 = sha256Hex(Buffer.from(bytes, 'utf8'));
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, bytes, 'utf8');
  renameSync(tmpPath, outPath);
  if (hashFilePath) {
    mkdirSync(dirname(hashFilePath), { recursive: true });
    writeFileSync(hashFilePath, `${fileSha256}  ${basename(outPath)}\n`, 'utf8');
  }
  return { fileSha256, bytesWritten: Buffer.byteLength(bytes, 'utf8') };
}

function parseCliArgs(argv) {
  const journals = [];
  let outPath = null;
  let hashFilePath = null;
  let runIndex;
  let venue;
  let market;
  let side;
  let maxSolLossLamports;
  let maxUsdcLossRaw;
  let resolveRpc = false;
  let rpcPrimary = DEFAULT_PUBLIC_ENDPOINTS[0];
  let rpcSecondary = DEFAULT_PUBLIC_ENDPOINTS[1];
  let maxRequests = 40;

  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith('--')) fail('INVALID_ARGS', `${flag} requires a value`);
    return [val, idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--journal' || arg === '-j') {
      let val;
      [val, i] = take(arg, i);
      journals.push({ path: resolve(val), displayPath: val });
    } else if (arg === '--out' || arg === '-o') {
      [outPath, i] = take(arg, i);
    } else if (arg === '--hash-file') {
      [hashFilePath, i] = take(arg, i);
    } else if (arg === '--run') {
      let val;
      [val, i] = take(arg, i);
      runIndex = Number(val);
      if (!Number.isInteger(runIndex) || runIndex < 1) fail('INVALID_ARGS', `--run must be a positive integer`);
    } else if (arg === '--venue') {
      [venue, i] = take(arg, i);
    } else if (arg === '--market') {
      [market, i] = take(arg, i);
    } else if (arg === '--side') {
      [side, i] = take(arg, i);
    } else if (arg === '--max-sol-loss') {
      [maxSolLossLamports, i] = take(arg, i);
    } else if (arg === '--max-usdc-loss') {
      [maxUsdcLossRaw, i] = take(arg, i);
    } else if (arg === '--resolve-rpc') {
      resolveRpc = true;
    } else if (arg === '--rpc-primary') {
      [rpcPrimary, i] = take(arg, i);
    } else if (arg === '--rpc-secondary') {
      [rpcSecondary, i] = take(arg, i);
    } else if (arg === '--max-requests') {
      let val;
      [val, i] = take(arg, i);
      maxRequests = Number(val);
    } else if (!arg.startsWith('--')) {
      journals.push({ path: resolve(arg), displayPath: arg });
    } else {
      fail('INVALID_ARGS', `Unknown argument: ${arg}`);
    }
  }

  if (journals.length === 0) fail('INVALID_ARGS', 'Provide at least one --journal <path>');
  if (!outPath) fail('INVALID_ARGS', 'Required --out <path> (e.g. proof/cut1/signatures.json)');

  return {
    journals,
    outPath: resolve(outPath),
    hashFilePath: hashFilePath ? resolve(hashFilePath) : null,
    runIndex,
    venue,
    market,
    side,
    maxSolLossLamports,
    maxUsdcLossRaw,
    resolveRpc,
    rpcPrimary,
    rpcSecondary,
    maxRequests,
  };
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await collectJournals(opts.journals, opts);
    const written = writeProofAtomic(opts.outPath, result.document, opts.hashFilePath);
    console.log(
      `CUT1-COLLECT PASS venues=${result.document.venues.length} signatures=${result.signatureCount} sha=${written.fileSha256} out=${opts.outPath}`,
    );
  } catch (err) {
    const code = err?.code ?? 'COLLECT_FAILED';
    console.error(`${code}: ${err.message}`);
    console.log(`CUT1-COLLECT FAIL code=${code}`);
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}
