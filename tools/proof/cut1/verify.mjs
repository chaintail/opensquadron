#!/usr/bin/env node
/**
 * Cut 1 proof verifier (`tools/proof/cut1/verify.mjs`).
 *
 * Offline mode (`--offline`):
 * - Strict JSON parse (no duplicate keys), schema validation (`signatures.schema.json`),
 *   internal consistency, PDA derivation, distinct approvers, threshold count, slot order,
 *   ledger math/tolerance, content SHA-256 and recorded file SHA-256.
 *
 * Live mode (default, read-only, TWO independent public endpoints that must agree):
 * - All offline checks PLUS:
 * - Every signature is finalized and error-free on BOTH endpoints;
 * - Every finalized transaction agrees structurally/byte-for-byte across BOTH endpoints;
 * - Create, approvals, execute, keeper fill, and close decode to the exact claimed roles
 *   via the repository's own decoders (`@opensquadron/txcheck`, `@opensquadron/squads`,
 *   `@opensquadron/decode`, `@opensquadron/venue-jupiter`, `@opensquadron/venue-percolator`,
 *   `@opensquadron/venue-phoenix`);
 * - Approvals come from distinct on-chain Vote members and meet the on-chain threshold
 *   (confirmed unchanged at that slot via `staleTransactionIndex < proposalIndex`);
 * - Slot ordering holds across finalized slots on chain;
 * - Keeper fills are signed by an external venue keeper (never a squadron member/vault)
 *   and fill the exact order (`PositionRequest` + `Position`) placed by the execute CPI;
 * - Vault SOL & USDC balances before and after match the finalized boundary transactions
 *   and stay within the stated demo ledger fee/rent tolerance.
 *
 * Output: ONE summary line `CUT1-PROOF PASS|FAIL venues=n signatures=n checks=a/b`
 * plus a structured JSON report. Non-zero exit code on any failure.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeLookupTable } from '@opensquadron/solana';
import { decodeMultisig, decodeSquadsAccount } from '@opensquadron/squads';
import { decodeVaultMessage, proposalPda, SQUADS_PROGRAM_ID, squadsInstructionName } from '@opensquadron/txcheck';
import {
  createDualRpcClient,
  DEFAULT_PUBLIC_ENDPOINTS,
  listAllSignatureRecords,
  listVenueSignatureRecords,
  parseJsonStrict,
  PROOF_FORMAT,
  REHEARSAL_SQUADRON,
  sha256Hex,
  TOOL_VERSION,
  validateOfflineConsistency,
  validateProofSchema,
  VENUE_PROGRAMS,
} from './common.mjs';
import {
  extractRpcTxView,
  extractVaultBalancesFromTx,
  verifyApproveTransaction,
  verifyCreateTransaction,
  verifyExecuteTransaction,
  verifyJupiterKeeperFill,
} from './decode-tx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
export const DEFAULT_PROOF_PATH = join(REPO_ROOT, 'proof', 'cut1', 'signatures.json');
export const DEFAULT_HASH_PATH = join(HERE, 'signatures.sha256');
export const DEFAULT_MAX_REQUESTS = 80;
export const SELFTEST_MAX_REQUESTS = 40;

/** Parses a `<64-hex>  <filename>` or raw `<64-hex>` hash file. */
export function parseRecordedHashFile(text) {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const token = first.split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{64}$/.test(token)) {
    throw new Error(`Invalid recorded sha256 hash file content: "${first}"`);
  }
  return token;
}

/** Picks a second independent public RPC endpoint given a primary endpoint. */
export function selectSecondaryEndpoint(primary, explicitSecondary) {
  if (explicitSecondary) return explicitSecondary;
  try {
    const primaryHost = new URL(primary).hostname;
    for (const candidate of DEFAULT_PUBLIC_ENDPOINTS) {
      if (new URL(candidate).hostname !== primaryHost) return candidate;
    }
  } catch {
    // Fall through to default secondary; checkEndpointPair will validate
  }
  return DEFAULT_PUBLIC_ENDPOINTS[1];
}

function countChecks(checks) {
  const passed = checks.filter(c => c.status === 'PASS').length;
  return { passed, total: checks.length };
}

export function formatSummaryLine(report) {
  return `CUT1-PROOF ${report.status} venues=${report.venues} signatures=${report.signatures} checks=${report.checksPassed}/${report.checksTotal}`;
}

/**
 * Verifies a Cut 1 proof JSON document (offline only when `options.offline === true`,
 * or offline + two-endpoint read-only chain verification when `options.offline === false`).
 */
export async function verifyCut1Proof(proofPath, options = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const offline = Boolean(options.offline);
  const checks = [];
  const addCheck = (name, ok, code, detail) => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', ...(ok ? {} : { code }), detail });
  };

  let rawBytes;
  try {
    rawBytes = readFileSync(proofPath);
  } catch (err) {
    addCheck('read-proof-file', false, 'FILE_MISSING', `Could not read ${proofPath}: ${err.message}`);
    return buildReport({ status: 'FAIL', mode: offline ? 'offline' : 'live', proofPath, venues: 0, signatures: 0, checks, startedAt, t0 });
  }

  const fileSha256 = sha256Hex(rawBytes);
  let expectedFileSha256 = options.expectedSha256 ?? null;
  if (expectedFileSha256 === null && options.hashFilePath && existsSync(options.hashFilePath)) {
    try {
      expectedFileSha256 = parseRecordedHashFile(readFileSync(options.hashFilePath, 'utf8'));
    } catch (err) {
      addCheck('read-hash-file', false, 'RECORDED_HASH_INVALID', err.message);
      return buildReport({ status: 'FAIL', mode: offline ? 'offline' : 'live', proofPath, fileSha256, venues: 0, signatures: 0, checks, startedAt, t0 });
    }
  }

  let doc;
  try {
    doc = parseJsonStrict(rawBytes.toString('utf8'), proofPath);
    addCheck('strict-json-parse', true, null, 'valid JSON without duplicate keys');
  } catch (err) {
    addCheck('strict-json-parse', false, err.code ?? 'JSON_INVALID', err.message);
    return buildReport({ status: 'FAIL', mode: offline ? 'offline' : 'live', proofPath, fileSha256, venues: 0, signatures: 0, checks, startedAt, t0 });
  }

  const schemaErrors = validateProofSchema(doc);
  addCheck(
    'schema',
    schemaErrors.length === 0,
    'SCHEMA_INVALID',
    schemaErrors.length === 0
      ? `conforms to ${PROOF_FORMAT}`
      : schemaErrors.slice(0, 5).map(e => `${e.path || '/'}: ${e.message}`).join('; '),
  );
  if (schemaErrors.length > 0) {
    const venuesCount = Array.isArray(doc?.venues) ? doc.venues.length : 0;
    const sigCount = Array.isArray(doc?.venues) ? listAllSignatureRecords(doc).length : 0;
    return buildReport({ status: 'FAIL', mode: offline ? 'offline' : 'live', proofPath, fileSha256, venues: venuesCount, signatures: sigCount, checks, startedAt, t0 });
  }

  const allEntries = listAllSignatureRecords(doc);
  const venuesCount = doc.venues.length;
  const signaturesCount = allEntries.length;

  // Offline consistency, hash, PDA, distinct approvers, threshold, slot order, ledger math
  const offlineChecks = validateOfflineConsistency(doc, { rawBytes, expectedFileSha256 });
  checks.push(...offlineChecks);

  if (offline) {
    const ok = checks.every(c => c.status === 'PASS');
    return buildReport({
      status: ok ? 'PASS' : 'FAIL',
      mode: 'offline',
      proofPath,
      fileSha256,
      venues: venuesCount,
      signatures: signaturesCount,
      checks,
      startedAt,
      t0,
    });
  }

  // ---- Live two-endpoint chain verification ----
  const primary = options.rpcPrimary ?? process.env.SOLANA_RPC_URL ?? DEFAULT_PUBLIC_ENDPOINTS[0];
  const secondary = selectSecondaryEndpoint(primary, options.rpcSecondary ?? process.env.SOLANA_RPC_SECONDARY);
  const maxRequests = options.maxRequests ?? DEFAULT_MAX_REQUESTS;

  let rpc;
  try {
    rpc = options.rpcClient ?? createDualRpcClient([primary, secondary], {
      fetchImpl: options.fetchImpl,
      maxRequests,
      timeoutMs: options.timeoutMs ?? 20_000,
      maxRetries: options.maxRetries ?? 4,
      baseBackoffMs: options.baseBackoffMs ?? 600,
      sleep: options.sleep,
    });
    addCheck('rpc-endpoints-independent', true, null, `${rpc.endpoints[0]} + ${rpc.endpoints[1]}`);
  } catch (err) {
    addCheck('rpc-endpoints-independent', false, err.code ?? 'INVALID_ENDPOINT_PAIR', err.message);
    return buildReport({ status: 'FAIL', mode: 'live', proofPath, fileSha256, venues: venuesCount, signatures: signaturesCount, checks, startedAt, t0 });
  }

  const uniqueSigs = [...new Set(allEntries.map(e => e.record.signature))];
  const txBySig = new Map();
  const statusBySig = new Map();

  // 1. Batch getSignatureStatuses on BOTH independent endpoints
  try {
    const statuses = await rpc.getSignatureStatusesVerified(uniqueSigs);
    for (let i = 0; i < uniqueSigs.length; i++) {
      statusBySig.set(uniqueSigs[i], statuses[i]);
    }
    const bad = [];
    for (const entry of allEntries) {
      const s = statusBySig.get(entry.record.signature);
      if (!s || s.confirmationStatus !== 'finalized') {
        bad.push(`${entry.venue.venue}.${entry.record.role}: absent or not finalized`);
      } else if (s.err !== null) {
        bad.push(`${entry.venue.venue}.${entry.record.role}: on-chain error ${JSON.stringify(s.err)}`);
      } else if (s.slot !== entry.record.slot) {
        bad.push(`${entry.venue.venue}.${entry.record.role}: recorded slot ${entry.record.slot} != finalized slot ${s.slot}`);
      }
    }
    const failCode = bad.some(b => b.includes('on-chain error')) ? 'TX_FAILED' : 'STATUS_UNFINALIZED';
    addCheck(
      'chain.signature-statuses',
      bad.length === 0,
      failCode,
      bad.length === 0 ? `${uniqueSigs.length} finalized & error-free on both endpoints` : bad.join('; '),
    );
  } catch (err) {
    addCheck('chain.signature-statuses', false, err.code ?? 'RPC_ERROR', err.message);
    return buildReport({ status: 'FAIL', mode: 'live', proofPath, fileSha256, venues: venuesCount, signatures: signaturesCount, checks, rpc: rpc.stats(), endpoints: rpc.endpoints, startedAt, t0 });
  }

  // 2. Fetch every finalized transaction on BOTH independent endpoints and assert exact agreement
  try {
    for (const sig of uniqueSigs) {
      const tx = await rpc.getTransactionVerified(sig);
      if (!tx || !tx.meta || !tx.transaction?.message) {
        const err = new Error(`Finalized transaction ${sig} unavailable`);
        err.code = 'TX_UNAVAILABLE';
        throw err;
      }
      if (tx.meta.err !== null) {
        const err = new Error(`Transaction ${sig} failed on chain: ${JSON.stringify(tx.meta.err)}`);
        err.code = 'TX_FAILED';
        throw err;
      }
      const st = statusBySig.get(sig);
      if (st && tx.slot !== st.slot) {
        const err = new Error(`Transaction ${sig} slot ${tx.slot} != status slot ${st.slot}`);
        err.code = 'SLOT_MISMATCH';
        throw err;
      }
      if (tx.transaction.signatures?.[0] !== sig) {
        const err = new Error(`Transaction signature mismatch for ${sig}`);
        err.code = 'SIGNATURE_MISMATCH';
        throw err;
      }
      txBySig.set(sig, tx);
    }
    addCheck('chain.transactions-agreed', true, null, `${uniqueSigs.length} finalized transactions agreed across both endpoints`);
  } catch (err) {
    addCheck('chain.transactions-agreed', false, err.code ?? 'RPC_ERROR', err.message);
    return buildReport({ status: 'FAIL', mode: 'live', proofPath, fileSha256, venues: venuesCount, signatures: signaturesCount, checks, rpc: rpc.stats(), endpoints: rpc.endpoints, startedAt, t0 });
  }

  // 3. Read on-chain Multisig (+ optional Proposal accounts) on BOTH independent endpoints
  let onChainMultisig = null;
  let memberMasks = new Map();
  let onChainThreshold = doc.squadron.threshold;
  let staleIndex = 0n;
  const proposalAccountsByKey = new Map();

  try {
    const proposalAddresses = [];
    for (const v of doc.venues) {
      proposalAddresses.push(proposalPda(doc.squadron.multisig, BigInt(v.openProposalIndex)));
      proposalAddresses.push(proposalPda(doc.squadron.multisig, BigInt(v.closeProposalIndex)));
    }
    const accountAddresses = [doc.squadron.multisig, ...proposalAddresses];
    const accounts = await rpc.getMultipleAccountsVerified(accountAddresses);
    const msInfo = accounts[0];
    if (!msInfo) {
      const err = new Error(`Multisig account ${doc.squadron.multisig} not found on chain`);
      err.code = 'MULTISIG_MISSING';
      throw err;
    }
    onChainMultisig = decodeMultisig(msInfo);
    onChainThreshold = onChainMultisig.threshold;
    staleIndex = BigInt(onChainMultisig.staleTransactionIndex.toString());
    memberMasks = new Map(onChainMultisig.members.map(m => [m.key.toBase58(), m.permissions.mask]));

    for (let i = 0; i < proposalAddresses.length; i++) {
      if (accounts[1 + i]) proposalAccountsByKey.set(proposalAddresses[i], accounts[1 + i]);
    }

    const minProposalIdx = doc.venues.reduce(
      (min, v) => (BigInt(v.openProposalIndex) < min ? BigInt(v.openProposalIndex) : min),
      BigInt(doc.venues[0].openProposalIndex),
    );
    const configUnchangedSinceProof = staleIndex < minProposalIdx;
    const msOk = onChainThreshold === doc.squadron.threshold && configUnchangedSinceProof;
    addCheck(
      'chain.multisig-state',
      msOk,
      'MULTISIG_STATE_MISMATCH',
      msOk
        ? `threshold=${onChainThreshold} members=${memberMasks.size} timeLock=${onChainMultisig.timeLock}s staleIndex=${staleIndex} < #${minProposalIdx}`
        : `on-chain threshold=${onChainThreshold} (proof=${doc.squadron.threshold}), staleIndex=${staleIndex}, minProposal=#${minProposalIdx}`,
    );
  } catch (err) {
    addCheck('chain.multisig-state', false, err.code ?? 'MULTISIG_DECODE_ERROR', err.message);
    return buildReport({ status: 'FAIL', mode: 'live', proofPath, fileSha256, venues: venuesCount, signatures: signaturesCount, checks, rpc: rpc.stats(), endpoints: rpc.endpoints, startedAt, t0 });
  }

  const allSquadronMembers = [...memberMasks.keys()];

  // Collect any lookup tables referenced inside inner vault messages (typically 0 in Cut 1)
  const lookupTableCache = new Map();
  async function loadLookupTablesForCreate(createTx) {
    const view = extractRpcTxView(createTx);
    const vtc = view.topInstructions.find(
      ix => ix.programId === SQUADS_PROGRAM_ID && ix.data && squadsInstructionName(ix.data) === 'vault_transaction_create',
    );
    if (!vtc || vtc.data.length < 14) return [];
    const msgLen = (vtc.data[10] | (vtc.data[11] << 8) | (vtc.data[12] << 16) | (vtc.data[13] << 24)) >>> 0;
    if (14 + msgLen > vtc.data.length) return [];
    let addresses = [];
    try {
      const vm = decodeVaultMessage(vtc.data.subarray(14, 14 + msgLen), 0);
      addresses = vm.addressTableLookups.map(l => l.accountKey);
    } catch {
      return [];
    }
    if (addresses.length === 0) return [];
    const missing = addresses.filter(a => !lookupTableCache.has(a));
    if (missing.length > 0) {
      const infos = await rpc.getMultipleAccountsVerified(missing);
      for (let i = 0; i < missing.length; i++) {
        if (infos[i]) lookupTableCache.set(missing[i], decodeLookupTable(infos[i]));
      }
    }
    return addresses.map(a => lookupTableCache.get(a)).filter(Boolean);
  }

  // 4. Per-venue deep cryptographic & decoder verification
  const boundaryVaultObservations = [];

  for (const v of doc.venues) {
    const verifyPhase = async (phaseName, createRec, approvalRecs, executeRec, fillRec, proposalIndex) => {
      const createTx = txBySig.get(createRec.signature);
      const executeTx = txBySig.get(executeRec.signature);

      // Verify creator has Initiate permission on chain
      const creatorMask = memberMasks.get(createRec.signer) ?? 0;
      addCheck(
        `chain.${v.venue}.${phaseName}.creator-permission`,
        (creatorMask & 1) !== 0,
        'UNAUTHORIZED_CREATOR',
        (creatorMask & 1) !== 0
          ? `creator ${createRec.signer} holds Initiate`
          : `creator ${createRec.signer} lacks Initiate permission on chain (mask=${creatorMask})`,
      );

      // Decode & verify create transaction
      const lookupTables = await loadLookupTablesForCreate(createTx);
      const createRes = verifyCreateTransaction(createTx, {
        phase: phaseName,
        multisig: doc.squadron.multisig,
        vault: doc.squadron.vault,
        vaultIndex: doc.squadron.vaultIndex,
        proposalIndex,
        signer: createRec.signer,
        venue: v.venue,
        venueProgramId: v.programId,
        market: v.market,
        side: v.side,
        positionAccount: v.positionAccount,
        expectedOpenSizeUsd: phaseName === 'open' ? v.expectedOpenSizeUsd : undefined,
        expectedOpenSizeBase: phaseName === 'open' ? v.expectedOpenSizeBase : undefined,
        bundledApprove: Boolean(createRec.bundledApprove),
        lookupTables,
      });
      addCheck(
        `chain.${v.venue}.${phaseName}.create`,
        createRes.ok,
        createRes.code ?? 'CREATE_DECODE_MISMATCH',
        createRes.ok
          ? `decoded ${createRes.decodedAction?.kind} ${v.venue} ${v.market} ${v.side} #${proposalIndex}${createRes.decodedAction?.sizeUsd ? ` sizeUsd=${createRes.decodedAction.sizeUsd}` : ''}${createRes.decodedAction?.sizeBase ? ` sizeBase=${createRes.decodedAction.sizeBase}` : ''}`
          : createRes.errors.join('; '),
      );

      // Decode & verify every approval transaction + distinct on-chain Vote members + on-chain threshold
      const verifiedApprovers = new Set();
      if (createRec.bundledApprove && createRes.bundledApproved) {
        if ((creatorMask & 2) !== 0) verifiedApprovers.add(createRec.signer);
        else addCheck(`chain.${v.venue}.${phaseName}.bundled-voter`, false, 'UNAUTHORIZED_VOTER', `bundled creator ${createRec.signer} lacks Vote permission`);
      }

      const approvalSlots = [];
      if (createRec.bundledApprove) approvalSlots.push(createTx.slot);
      let duplicateApproverFound = false;

      for (let i = 0; i < approvalRecs.length; i++) {
        const appRec = approvalRecs[i];
        const appTx = txBySig.get(appRec.signature);
        const voterMask = memberMasks.get(appRec.signer) ?? 0;
        const appRes = verifyApproveTransaction(appTx, {
          multisig: doc.squadron.multisig,
          proposalIndex,
          signer: appRec.signer,
        });
        const voterOk = (voterMask & 2) !== 0;
        const dup = verifiedApprovers.has(appRec.signer);
        if (dup) duplicateApproverFound = true;
        const ok = appRes.ok && voterOk && !dup;
        const code = !appRes.ok
          ? (appRes.code ?? 'APPROVE_DECODE_MISMATCH')
          : dup ? 'DUPLICATE_APPROVER' : 'UNAUTHORIZED_VOTER';
        const msg = ok
          ? `voter ${appRec.signer} approved #${proposalIndex} @${appTx.slot}`
          : [
              ...appRes.errors,
              ...(!voterOk ? [`${appRec.signer} lacks Vote permission on chain`] : []),
              ...(dup ? [`duplicate approval by ${appRec.signer}`] : []),
            ].join('; ');
        addCheck(`chain.${v.venue}.${phaseName}.approve[${i}]`, ok, code, msg);
        if (ok) verifiedApprovers.add(appRec.signer);
        approvalSlots.push(appTx.slot);
      }

      const thresholdMet = !duplicateApproverFound && verifiedApprovers.size >= onChainThreshold;
      addCheck(
        `chain.${v.venue}.${phaseName}.threshold`,
        thresholdMet,
        duplicateApproverFound ? 'DUPLICATE_APPROVER' : 'INSUFFICIENT_APPROVALS',
        thresholdMet
          ? `${verifiedApprovers.size} distinct on-chain voters >= threshold ${onChainThreshold}`
          : `only ${verifiedApprovers.size} distinct valid voters (duplicate=${duplicateApproverFound}), on-chain threshold is ${onChainThreshold}`,
      );

      // Cross-check on-chain Proposal account if still present (not yet reclaimed)
      const propAddr = proposalPda(doc.squadron.multisig, BigInt(proposalIndex));
      const propInfo = proposalAccountsByKey.get(propAddr);
      if (propInfo) {
        try {
          const decodedProp = decodeSquadsAccount(propInfo, 'Proposal');
          const propApproved = new Set(decodedProp.approved.map(k => k.toBase58()));
          const propIdxOk = decodedProp.transactionIndex.toString() === proposalIndex;
          const allRecordedPresent = [...verifiedApprovers].every(a => propApproved.has(a));
          const executedStatus = decodedProp.status?.__kind === 'Executed';
          const ok = propIdxOk && allRecordedPresent && executedStatus;
          addCheck(
            `chain.${v.venue}.${phaseName}.proposal-account`,
            ok,
            'PROPOSAL_STATE_MISMATCH',
            ok
              ? `Proposal #${proposalIndex} Executed on chain (${propApproved.size} approvals)`
              : `Proposal #${proposalIndex} state mismatch (index=${decodedProp.transactionIndex}, status=${decodedProp.status?.__kind}, approvedMatch=${allRecordedPresent})`,
          );
        } catch (err) {
          addCheck(`chain.${v.venue}.${phaseName}.proposal-account`, false, 'PROPOSAL_DECODE_ERROR', err.message);
        }
      }

      // Decode & verify execute transaction + executor permission + inner CPI match
      const execMask = memberMasks.get(executeRec.signer) ?? 0;
      const execRes = verifyExecuteTransaction(executeTx, {
        multisig: doc.squadron.multisig,
        vault: doc.squadron.vault,
        proposalIndex,
        signer: executeRec.signer,
        venue: v.venue,
        venueProgramId: v.programId,
        positionAccount: v.positionAccount,
        expectedInnerInstructions: createRes.innerInstructions,
      });
      const execPermOk = (execMask & 4) !== 0;
      addCheck(
        `chain.${v.venue}.${phaseName}.execute`,
        execRes.ok && execPermOk,
        !execRes.ok ? (execRes.code ?? 'EXECUTE_DECODE_MISMATCH') : 'UNAUTHORIZED_EXECUTOR',
        execRes.ok && execPermOk
          ? `executed #${proposalIndex} by ${executeRec.signer} @${executeTx.slot}${execRes.requestPda ? ` request=${execRes.requestPda}` : ''}`
          : [...execRes.errors, ...(!execPermOk ? [`${executeRec.signer} lacks Execute permission on chain`] : [])].join('; '),
      );

      // Verify finalized on-chain slot order
      const maxAppSlot = approvalSlots.length > 0 ? Math.max(...approvalSlots) : createTx.slot;
      const minAppSlot = approvalSlots.length > 0 ? Math.min(...approvalSlots) : createTx.slot;
      const fillTx = fillRec ? txBySig.get(fillRec.signature) : null;
      const slotsOk =
        createTx.slot <= minAppSlot &&
        maxAppSlot <= executeTx.slot &&
        (!fillTx || executeTx.slot <= fillTx.slot);
      addCheck(
        `chain.${v.venue}.${phaseName}.slots`,
        slotsOk,
        'SLOT_ORDER_INVALID',
        slotsOk
          ? `create@${createTx.slot} <= approve@${minAppSlot}..${maxAppSlot} <= execute@${executeTx.slot}${fillTx ? ` <= fill@${fillTx.slot}` : ''}`
          : `out-of-order finalized slots: create@${createTx.slot} approve@${minAppSlot}..${maxAppSlot} execute@${executeTx.slot}${fillTx ? ` fill@${fillTx.slot}` : ''}`,
      );

      // Verify keeper fill (when settle === 'keeper')
      if (v.settle === 'keeper') {
        if (!fillRec || !fillTx || !execRes.requestPda || !execRes.positionPda) {
          addCheck(
            `chain.${v.venue}.${phaseName}.keeperFill`,
            false,
            'KEEPER_ORDER_MISMATCH',
            'missing keeper fill tx or execute CPI request/position PDA',
          );
        } else {
          const fillRes = verifyJupiterKeeperFill(fillTx, {
            phase: phaseName,
            multisig: doc.squadron.multisig,
            vault: doc.squadron.vault,
            requestPda: execRes.requestPda,
            positionPda: execRes.positionPda,
            signer: fillRec.signer,
            squadronMembers: allSquadronMembers,
            allowedKeepers: options.allowedKeepers ? new Set(options.allowedKeepers) : null,
          });
          addCheck(
            `chain.${v.venue}.${phaseName}.keeperFill`,
            fillRes.ok,
            fillRes.code ?? 'KEEPER_ORDER_MISMATCH',
            fillRes.ok
              ? `keeper ${fillRes.keeper} filled ${execRes.requestPda} @${fillTx.slot}`
              : fillRes.errors.join('; '),
          );
        }
      }

      return { createTx, executeTx, fillTx, execRes };
    };

    const openOut = await verifyPhase('open', v.create, v.approvals, v.execute, v.keeperFill, v.openProposalIndex);
    const closeOut = await verifyPhase('close', v.close.create, v.close.approvals, v.close.execute, v.close.keeperFill, v.closeProposalIndex);

    // Cross-phase finalized slot ordering
    const openSettledSlot = openOut.fillTx ? openOut.fillTx.slot : openOut.executeTx.slot;
    const crossSlotsOk = openSettledSlot <= closeOut.executeTx.slot && openOut.createTx.slot <= closeOut.createTx.slot;
    addCheck(
      `chain.${v.venue}.open-before-close-slots`,
      crossSlotsOk,
      'SLOT_ORDER_INVALID',
      crossSlotsOk
        ? `open settled @${openSettledSlot} <= close execute @${closeOut.executeTx.slot}`
        : `close execute @${closeOut.executeTx.slot} precedes open settlement @${openSettledSlot}`,
    );

    // Extract on-chain boundary vault balances from open.execute (pre) and close settle tx (post)
    const preBal = extractVaultBalancesFromTx(openOut.executeTx, doc.squadron.vault, doc.squadron.vaultUsdcAta);
    const postTx = closeOut.fillTx ?? closeOut.executeTx;
    const postBal = extractVaultBalancesFromTx(postTx, doc.squadron.vault, doc.squadron.vaultUsdcAta);
    boundaryVaultObservations.push({
      venue: v.venue,
      openSlot: openOut.executeTx.slot,
      closeSlot: postTx.slot,
      preBal,
      postBal,
    });
  }

  // 5. Verify recorded ledger before/after against on-chain boundary transaction balances & fee tolerance
  boundaryVaultObservations.sort((a, b) => a.openSlot - b.openSlot);
  const firstObs = boundaryVaultObservations[0];
  const lastObs = boundaryVaultObservations.at(-1);
  const ledgerErrors = [];

  if (!firstObs?.preBal.solPre || !lastObs?.postBal.solPost) {
    ledgerErrors.push('unable to observe vault SOL balance in boundary execute/fill transactions');
  } else {
    if (firstObs.preBal.solPre !== doc.ledger.before.vaultLamports) {
      ledgerErrors.push(`on-chain vault SOL before (${firstObs.preBal.solPre}) != ledger.before (${doc.ledger.before.vaultLamports})`);
    }
    if (lastObs.postBal.solPost !== doc.ledger.after.vaultLamports) {
      ledgerErrors.push(`on-chain vault SOL after (${lastObs.postBal.solPost}) != ledger.after (${doc.ledger.after.vaultLamports})`);
    }
    const chainSolLoss = BigInt(firstObs.preBal.solPre) > BigInt(lastObs.postBal.solPost)
      ? BigInt(firstObs.preBal.solPre) - BigInt(lastObs.postBal.solPost)
      : 0n;
    if (chainSolLoss > BigInt(doc.ledger.tolerance.maxSolLossLamports)) {
      ledgerErrors.push(`on-chain vault SOL loss ${chainSolLoss} exceeds tolerance ${doc.ledger.tolerance.maxSolLossLamports}`);
    }
  }

  if (!firstObs?.preBal.usdcPre || !lastObs?.postBal.usdcPost) {
    ledgerErrors.push('unable to observe vault USDC balance in boundary execute/fill transactions');
  } else {
    if (firstObs.preBal.usdcPre !== doc.ledger.before.vaultUsdcRaw) {
      ledgerErrors.push(`on-chain vault USDC before (${firstObs.preBal.usdcPre}) != ledger.before (${doc.ledger.before.vaultUsdcRaw})`);
    }
    if (lastObs.postBal.usdcPost !== doc.ledger.after.vaultUsdcRaw) {
      ledgerErrors.push(`on-chain vault USDC after (${lastObs.postBal.usdcPost}) != ledger.after (${doc.ledger.after.vaultUsdcRaw})`);
    }
    const chainUsdcLoss = BigInt(firstObs.preBal.usdcPre) > BigInt(lastObs.postBal.usdcPost)
      ? BigInt(firstObs.preBal.usdcPre) - BigInt(lastObs.postBal.usdcPost)
      : 0n;
    if (chainUsdcLoss > BigInt(doc.ledger.tolerance.maxUsdcLossRaw)) {
      ledgerErrors.push(`on-chain vault USDC loss ${chainUsdcLoss} exceeds tolerance ${doc.ledger.tolerance.maxUsdcLossRaw}`);
    }
  }

  addCheck(
    'chain.ledger-balances',
    ledgerErrors.length === 0,
    ledgerErrors.some(e => e.includes('tolerance')) ? 'LEDGER_TOLERANCE_EXCEEDED' : 'LEDGER_MISMATCH',
    ledgerErrors.length === 0
      ? `SOL ${firstObs.preBal.solPre}->${lastObs.postBal.solPost}, USDC ${firstObs.preBal.usdcPre}->${lastObs.postBal.usdcPost} matches ledger within tolerance`
      : ledgerErrors.join('; '),
  );

  const ok = checks.every(c => c.status === 'PASS');
  return buildReport({
    status: ok ? 'PASS' : 'FAIL',
    mode: 'live',
    proofPath,
    fileSha256,
    venues: venuesCount,
    signatures: signaturesCount,
    checks,
    rpc: rpc.stats(),
    endpoints: rpc.endpoints,
    startedAt,
    t0,
  });
}

function buildReport({ status, mode, proofPath, fileSha256 = null, venues, signatures, checks, rpc = null, endpoints = null, startedAt, t0 }) {
  const { passed, total } = countChecks(checks);
  return {
    format: 'opensquadron-cut1-verify-report-v1',
    toolVersion: TOOL_VERSION,
    status,
    mode,
    proofPath,
    ...(fileSha256 ? { fileSha256 } : {}),
    venues,
    signatures,
    checksPassed: passed,
    checksTotal: total,
    ...(endpoints ? { endpoints } : {}),
    ...(rpc ? { rpc } : {}),
    startedAt,
    durationMs: Math.round(performance.now() - t0),
    checks,
  };
}

/**
 * Integration hook registered in `scripts/verify.mjs`.
 * - When `proof/cut1/signatures.json` does not exist yet, returns `{ status: 'not recorded yet' }` (PASS).
 * - Once `proof/cut1/signatures.json` exists, runs full offline checks (always) and two-endpoint
 *   live chain checks (when `offline === false`), throwing on any failure.
 */
export async function verifyCut1({ proofDirectory, offline, rpcPrimary, rpcSecondary, hashFilePath, fetchImpl } = {}) {
  const targetDir = proofDirectory ?? join(REPO_ROOT, 'proof');
  const proofPath = join(targetDir, 'cut1', 'signatures.json');
  if (!existsSync(proofPath)) {
    return { status: 'not recorded yet', path: 'cut1/signatures.json', mode: offline ? 'offline' : 'live' };
  }

  // Locate companion hash file: check custom proof dir first, then tools/proof/cut1/signatures.sha256 for repo proof dir
  const localHash = join(targetDir, 'cut1', 'signatures.sha256');
  const resolvedHash = hashFilePath
    ?? (existsSync(localHash) ? localHash : (resolve(targetDir) === resolve(join(REPO_ROOT, 'proof')) ? DEFAULT_HASH_PATH : null));

  const report = await verifyCut1Proof(proofPath, {
    offline: Boolean(offline),
    hashFilePath: resolvedHash,
    rpcPrimary,
    rpcSecondary,
    fetchImpl,
  });

  if (report.status !== 'PASS') {
    const firstFail = report.checks.find(c => c.status !== 'PASS');
    throw new Error(
      `${formatSummaryLine(report)} — ${firstFail?.name ?? 'unknown'}: ${firstFail?.detail ?? 'verification failed'}`,
    );
  }
  return {
    status: report.status,
    mode: report.mode,
    venues: report.venues,
    signatures: report.signatures,
    checks: `${report.checksPassed}/${report.checksTotal}`,
    sha256: report.fileSha256,
    ...(report.rpc ? { rpc: report.rpc } : {}),
  };
}

/**
 * Read-only live self-test against three existing mainnet signatures (one create, one approve,
 * one execute) from an earlier committed gate/proof receipt (default: `proof/ven02.json`).
 * Hard-capped at <= 40 RPC requests across two independent public endpoints.
 */
export async function verifySelfTest(options = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const receiptPath = options.receiptPath ?? join(REPO_ROOT, 'proof', 'ven02.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));

  const multisig = options.multisig ?? receipt.multisig ?? REHEARSAL_SQUADRON.multisig;
  const vault = options.vault ?? receipt.vault ?? REHEARSAL_SQUADRON.vault;
  const positionAccount = options.positionAccount ?? receipt.position;
  const proposalIndex = options.proposalIndex ?? receipt.cycles?.open?.index ?? '1';
  const createStep = receipt.steps['open-create'];
  const approveStep = receipt.steps['open-approve-1'];
  const executeStep = receipt.steps['open-execute'];

  const primary = options.rpcPrimary ?? DEFAULT_PUBLIC_ENDPOINTS[0];
  const secondary = selectSecondaryEndpoint(primary, options.rpcSecondary);
  const maxRequests = Math.min(options.maxRequests ?? SELFTEST_MAX_REQUESTS, SELFTEST_MAX_REQUESTS);

  const rpc = options.rpcClient ?? createDualRpcClient([primary, secondary], {
    fetchImpl: options.fetchImpl,
    maxRequests,
    timeoutMs: options.timeoutMs ?? 20_000,
    maxRetries: options.maxRetries ?? 4,
    baseBackoffMs: options.baseBackoffMs ?? 600,
  });

  const checks = [];
  const add = (name, ok, code, detail) => checks.push({ name, status: ok ? 'PASS' : 'FAIL', ...(ok ? {} : { code }), detail });

  const sigs = [createStep.signature, approveStep.signature, executeStep.signature];
  const statuses = await rpc.getSignatureStatusesVerified(sigs);
  const allFinalized = statuses.every(s => s && s.confirmationStatus === 'finalized' && s.err === null);
  add('selftest.statuses', allFinalized, 'STATUS_UNFINALIZED', allFinalized ? `3/3 finalized on both endpoints (${rpc.endpoints.join(' + ')})` : 'one or more signatures not finalized');

  const [createTx, approveTx, executeTx] = await Promise.all([
    rpc.getTransactionVerified(createStep.signature),
    rpc.getTransactionVerified(approveStep.signature),
    rpc.getTransactionVerified(executeStep.signature),
  ]);
  add('selftest.transactions-agreed', Boolean(createTx && approveTx && executeTx), 'TX_UNAVAILABLE', '3/3 finalized transactions agreed byte-for-byte across both endpoints');

  const [msInfo] = await rpc.getMultipleAccountsVerified([multisig]);
  const ms = msInfo ? decodeMultisig(msInfo) : null;
  const masks = new Map((ms?.members ?? []).map(m => [m.key.toBase58(), m.permissions.mask]));
  add('selftest.multisig', Boolean(ms), 'MULTISIG_MISSING', ms ? `multisig=${multisig} threshold=${ms.threshold} timeLock=${ms.timeLock}s members=${masks.size}` : 'multisig missing');

  const createRes = verifyCreateTransaction(createTx, {
    phase: 'open',
    multisig,
    vault,
    vaultIndex: 0,
    proposalIndex,
    signer: createStep.signer,
    venue: 'jupiter',
    venueProgramId: VENUE_PROGRAMS.jupiter,
    market: 'SOL',
    side: 'short',
    positionAccount,
    bundledApprove: false,
  });
  add(
    'selftest.decode-create',
    createRes.ok && ((masks.get(createStep.signer) ?? 0) & 1) !== 0,
    createRes.code ?? 'CREATE_DECODE_MISMATCH',
    createRes.ok
      ? `proposal=#${proposalIndex} decoded ${createRes.decodedAction.kind} jupiter ${createRes.decodedAction.market} ${createRes.decodedAction.side} sizeUsd=${createRes.decodedAction.sizeUsd} collateral=${createRes.decodedAction.collateral?.amount} USDC`
      : createRes.errors.join('; '),
  );

  const approveRes = verifyApproveTransaction(approveTx, {
    multisig,
    proposalIndex,
    signer: approveStep.signer,
  });
  add(
    'selftest.decode-approve',
    approveRes.ok && ((masks.get(approveStep.signer) ?? 0) & 2) !== 0,
    approveRes.code ?? 'APPROVE_DECODE_MISMATCH',
    approveRes.ok ? `voter=${approveStep.signer} approved #${proposalIndex} @slot ${approveTx.slot}` : approveRes.errors.join('; '),
  );

  const execRes = verifyExecuteTransaction(executeTx, {
    multisig,
    vault,
    proposalIndex,
    signer: executeStep.signer,
    venue: 'jupiter',
    venueProgramId: VENUE_PROGRAMS.jupiter,
    positionAccount,
    expectedInnerInstructions: createRes.innerInstructions,
  });
  add(
    'selftest.decode-execute',
    execRes.ok && ((masks.get(executeStep.signer) ?? 0) & 4) !== 0,
    execRes.code ?? 'EXECUTE_DECODE_MISMATCH',
    execRes.ok ? `executor=${executeStep.signer} executed #${proposalIndex} @slot ${executeTx.slot} request=${execRes.requestPda}` : execRes.errors.join('; '),
  );

  const slotsOk = createTx.slot < approveTx.slot && approveTx.slot < executeTx.slot;
  add('selftest.slot-order', slotsOk, 'SLOT_ORDER_INVALID', `create@${createTx.slot} < approve@${approveTx.slot} < execute@${executeTx.slot}`);

  const stats = rpc.stats();
  const budgetOk = stats.requests <= SELFTEST_MAX_REQUESTS;
  add('selftest.request-budget', budgetOk, 'REQUEST_BUDGET_EXCEEDED', `${stats.requests}/${SELFTEST_MAX_REQUESTS} RPC requests (retries=${stats.retries})`);

  const ok = checks.every(c => c.status === 'PASS');
  return buildReport({
    status: ok ? 'PASS' : 'FAIL',
    mode: 'self-test',
    proofPath: receiptPath,
    venues: 1,
    signatures: sigs.length,
    checks,
    rpc: stats,
    endpoints: rpc.endpoints,
    startedAt,
    t0,
  });
}

function parseCliArgs(argv) {
  let proofPath = DEFAULT_PROOF_PATH;
  let offline = false;
  let selfTest = false;
  let receiptPath = null;
  let hashFilePath = null;
  let expectedSha256 = null;
  let rpcPrimary = process.env.SOLANA_RPC_URL ?? DEFAULT_PUBLIC_ENDPOINTS[0];
  let rpcSecondary = process.env.SOLANA_RPC_SECONDARY ?? null;
  let maxRequests = null;
  let reportPath = null;
  let printJson = false;

  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
    return [val, idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') offline = true;
    else if (arg === '--self-test') selfTest = true;
    else if (arg === '--json') printJson = true;
    else if (arg === '--receipt') { [receiptPath, i] = take(arg, i); }
    else if (arg === '--hash-file') { [hashFilePath, i] = take(arg, i); }
    else if (arg === '--expected-sha256') { [expectedSha256, i] = take(arg, i); }
    else if (arg === '--rpc-primary' || arg === '--rpc') { [rpcPrimary, i] = take(arg, i); }
    else if (arg === '--rpc-secondary') { [rpcSecondary, i] = take(arg, i); }
    else if (arg === '--max-requests') {
      let val;
      [val, i] = take(arg, i);
      maxRequests = Number(val);
      if (!Number.isInteger(maxRequests) || maxRequests < 1) throw new Error('--max-requests must be a positive integer');
    } else if (arg === '--report') { [reportPath, i] = take(arg, i); }
    else if (!arg.startsWith('--')) proofPath = resolve(arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    proofPath,
    offline,
    selfTest,
    receiptPath: receiptPath ? resolve(receiptPath) : undefined,
    hashFilePath: hashFilePath ? resolve(hashFilePath) : (resolve(proofPath) === resolve(DEFAULT_PROOF_PATH) ? DEFAULT_HASH_PATH : null),
    expectedSha256,
    rpcPrimary,
    rpcSecondary,
    maxRequests,
    reportPath,
    printJson,
  };
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = opts.selfTest
      ? await verifySelfTest({
        receiptPath: opts.receiptPath,
        rpcPrimary: opts.rpcPrimary,
        rpcSecondary: opts.rpcSecondary,
        maxRequests: opts.maxRequests ?? SELFTEST_MAX_REQUESTS,
      })
      : await verifyCut1Proof(opts.proofPath, {
        offline: opts.offline,
        hashFilePath: opts.hashFilePath,
        expectedSha256: opts.expectedSha256,
        rpcPrimary: opts.rpcPrimary,
        rpcSecondary: opts.rpcSecondary,
        maxRequests: opts.maxRequests ?? DEFAULT_MAX_REQUESTS,
      });

    const outReportPath = opts.reportPath === '-'
      ? null
      : (opts.reportPath ? resolve(opts.reportPath) : join(tmpdir(), 'opensquadron-cut1-verify', `${Date.now()}-${process.pid}.json`));
    if (outReportPath) {
      mkdirSync(dirname(outReportPath), { recursive: true });
      writeFileSync(outReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    console.log(formatSummaryLine(report));
    if (opts.printJson || opts.reportPath === '-') {
      console.log(JSON.stringify(report, null, 2));
    }
    if (report.status !== 'PASS') process.exitCode = 1;
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    console.log('CUT1-PROOF FAIL venues=0 signatures=0 checks=0/1');
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}
