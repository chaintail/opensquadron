/**
 * Finalized RPC transaction decoding for Cut 1 proof verification.
 *
 * Uses the repository's own public package exports:
 * - `@opensquadron/txcheck`: Squads instruction discriminators, PDA derivations, VaultMessage decoder
 * - `@opensquadron/squads`: Multisig / Proposal account decoders
 * - `@opensquadron/decode`: stored-message decompilation and instruction decoder registry
 * - `@opensquadron/venue-jupiter`: Jupiter Perps request decoder & keeper transaction classifier
 * - `@opensquadron/venue-percolator`: Percolator trade/portfolio decoder (also built into `@opensquadron/decode`)
 * - `@opensquadron/venue-phoenix`: Phoenix Eternal/Ember decoder (also built into `@opensquadron/decode`)
 * - `@opensquadron/risk`: exact decimal comparisons
 */
import { createDecoderRegistry, decodeInstructions, decompileStoredMessage } from '@opensquadron/decode';
import { compare } from '@opensquadron/risk';
import {
  proposalPda,
  SQUADS_PROGRAM_ID,
  squadsInstructionName,
  transactionPda,
  decodeVaultMessage,
} from '@opensquadron/txcheck';
import {
  classifyKeeperTransaction,
  decode as decodeJupiter,
  JUPITER_POOL,
  JUPITER_PROGRAM_ID,
} from '@opensquadron/venue-jupiter';
import { decode as decodePercolator } from '@opensquadron/venue-percolator';
import { decodePhoenixInstructions, PHOENIX_EMBER_PROGRAM_ID, PHOENIX_ETERNAL_PROGRAM_ID } from '@opensquadron/venue-phoenix';
import { decodeBase58, USDC_MINT } from './common.mjs';

export const JUPITER_PERPETUALS_PDA = 'H4ND9aYttUVLFmNypZqLjZ52FYiGvdEB45GmwNoKEjTj';

// Anchor global discriminators for Jupiter keeper fill instructions (pinned in venue-jupiter/history.ts).
const JUPITER_INCREASE_FILL_DISCS = [
  [67, 147, 53, 23, 43, 57, 16, 67],     // increase_position4
  [114, 55, 106, 140, 199, 221, 32, 112], // increase_position_with_internal_swap
];
const JUPITER_DECREASE_FILL_DISCS = [
  [185, 161, 114, 175, 96, 148, 3, 170],  // decrease_position4
  [131, 17, 153, 110, 119, 100, 97, 38],  // decrease_position_with_internal_swap
  [108, 18, 203, 209, 227, 103, 65, 165], // decrease_position_with_tpsl
  [2, 111, 200, 231, 35, 65, 123, 235],   // decrease_position_with_tpsl_and_internal_swap
];

function matchesDisc(bytes, list) {
  if (!bytes || bytes.length < 8) return false;
  return list.some(disc => disc.every((b, idx) => bytes[idx] === b));
}

/** Builds a DecoderRegistry with Jupiter registered alongside the built-in Percolator & Phoenix decoders. */
export function createCut1DecoderRegistry() {
  return createDecoderRegistry().register(JUPITER_PROGRAM_ID, ix => {
    const action = decodeJupiter(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
}

/** Extracts full resolved account keys (static + loaded) and required outer signers from an RPC json tx. */
export function extractRpcTxView(tx) {
  const msg = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!msg || !meta || !Array.isArray(msg.accountKeys) || !Array.isArray(msg.instructions)) {
    throw new Error('Malformed RPC transaction object');
  }
  const staticKeys = msg.accountKeys.map(k => (typeof k === 'string' ? k : k.pubkey));
  const numReq = msg.header?.numRequiredSignatures;
  const signers = typeof msg.accountKeys[0] === 'object'
    ? msg.accountKeys.filter(k => k.signer).map(k => k.pubkey)
    : staticKeys.slice(0, Number.isInteger(numReq) ? numReq : 0);
  const loadedWritable = meta.loadedAddresses?.writable ?? [];
  const loadedReadonly = meta.loadedAddresses?.readonly ?? [];
  const allKeys = typeof msg.accountKeys[0] === 'object'
    ? staticKeys
    : [...staticKeys, ...loadedWritable, ...loadedReadonly];

  const topInstructions = msg.instructions.map((ix, index) => {
    const data = decodeBase58(ix.data);
    return {
      index,
      programId: ix.programId ?? allKeys[ix.programIdIndex],
      accounts: (ix.accounts ?? []).map(a => (typeof a === 'number' ? allKeys[a] : a)),
      data,
    };
  });

  const innerByOuter = new Map();
  for (const group of meta.innerInstructions ?? []) {
    innerByOuter.set(
      group.index,
      (group.instructions ?? []).map(ix => ({
        programId: ix.programId ?? allKeys[ix.programIdIndex],
        accounts: (ix.accounts ?? []).map(a => (typeof a === 'number' ? allKeys[a] : a)),
        data: decodeBase58(ix.data),
      })),
    );
  }

  return {
    slot: tx.slot,
    blockTime: tx.blockTime ?? null,
    signature: tx.transaction.signatures?.[0] ?? null,
    err: meta.err,
    fee: meta.fee ?? 0,
    staticKeys,
    allKeys,
    signers,
    topInstructions,
    innerByOuter,
    meta,
  };
}

/** Reads exact pre/post vault SOL lamports and vault USDC raw amount from a finalized tx's metadata. */
export function extractVaultBalancesFromTx(tx, vault, vaultUsdcAta) {
  const view = extractRpcTxView(tx);
  const vaultIdx = view.allKeys.indexOf(vault);
  const ataIdx = view.allKeys.indexOf(vaultUsdcAta);
  const solPre = vaultIdx >= 0 && view.meta.preBalances?.[vaultIdx] !== undefined
    ? BigInt(view.meta.preBalances[vaultIdx]).toString()
    : null;
  const solPost = vaultIdx >= 0 && view.meta.postBalances?.[vaultIdx] !== undefined
    ? BigInt(view.meta.postBalances[vaultIdx]).toString()
    : null;

  const findTok = (list) => {
    if (ataIdx < 0 || !Array.isArray(list)) return null;
    const hit = list.find(b => b.accountIndex === ataIdx && b.mint === USDC_MINT);
    return hit?.uiTokenAmount?.amount ?? null;
  };

  return {
    solPre,
    solPost,
    usdcPre: findTok(view.meta.preTokenBalances),
    usdcPost: findTok(view.meta.postTokenBalances),
  };
}

/** Reads u64 little-endian at byte offset from Uint8Array. */
function readU64Le(bytes, offset) {
  if (!bytes || offset + 8 > bytes.length) throw new Error('Truncated u64 in instruction data');
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[offset + i]);
  return v;
}

/** Reads u32 little-endian at byte offset from Uint8Array. */
function readU32Le(bytes, offset) {
  if (!bytes || offset + 4 > bytes.length) throw new Error('Truncated u32 in instruction data');
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** Parses `vault_transaction_create` instruction data (vaultIndex, ephemeralSigners, compact transactionMessage). */
function parseVaultTransactionCreateData(bytes) {
  if (!bytes || bytes.length < 14) throw new Error('vault_transaction_create data too short');
  const vaultIndex = bytes[8];
  const ephemeralSigners = bytes[9];
  const msgLen = readU32Le(bytes, 10);
  if (14 + msgLen > bytes.length) throw new Error('vault_transaction_create message length out of bounds');
  const transactionMessage = bytes.subarray(14, 14 + msgLen);
  return { vaultIndex, ephemeralSigners, transactionMessage };
}

/** Parses `proposal_create` instruction data (transactionIndex: u64, draft: bool). */
function parseProposalCreateData(bytes) {
  if (!bytes || bytes.length < 17) throw new Error('proposal_create data too short');
  const transactionIndex = readU64Le(bytes, 8);
  const draft = bytes[16] !== 0;
  return { transactionIndex, draft };
}

/**
 * Decodes inner instructions of a `vault_transaction_create` message using the repository's
 * `@opensquadron/txcheck`, `@opensquadron/decode`, and venue decoders.
 */
export function decodeInnerVaultMessage(compactBytes, { vault, lookupTables = [] } = {}) {
  // Structural validation through @opensquadron/txcheck's compact decoder first
  const vaultMessage = decodeVaultMessage(compactBytes, 0);
  // Decompile to Ix[] through @opensquadron/decode
  const instructions = decompileStoredMessage(compactBytes, { encoding: 'compact', lookupTables });
  const registry = createCut1DecoderRegistry();
  const context = { vault, requireVerifiedPortfolioOwners: false };

  // Phoenix sequences (deposit/withdraw) collapse cleanly through decodePhoenixInstructions;
  // all other instructions decode through DecoderRegistry (including Jupiter + Percolator + core).
  const hasPhoenix = instructions.some(ix => ix.programId === PHOENIX_ETERNAL_PROGRAM_ID || ix.programId === PHOENIX_EMBER_PROGRAM_ID);
  const actions = [];
  const flags = [];
  if (hasPhoenix) {
    const res = decodePhoenixInstructions(instructions);
    actions.push(...res.actions);
    flags.push(...res.flags);
  } else {
    const res = decodeInstructions(instructions, context, registry);
    actions.push(...res.actions);
    flags.push(...res.flags);
  }

  return { vaultMessage, instructions, actions, flags };
}

/**
 * Verifies a `create` transaction (`open.create` or `close.create`) against expected multisig,
 * proposalIndex, signer, venue, market, side, positionAccount, and optional bundled approval.
 */
export function verifyCreateTransaction(tx, expected) {
  const view = extractRpcTxView(tx);
  const errors = [];
  if (view.err !== null) {
    return { ok: false, code: 'TX_FAILED', errors: [`create tx failed on chain: ${JSON.stringify(view.err)}`] };
  }
  if (!view.signers.includes(expected.signer)) {
    errors.push(`expected creator signer ${expected.signer} did not sign tx (signers: ${view.signers.join(', ')})`);
  }

  const idxBig = BigInt(expected.proposalIndex);
  const expectedTxPda = transactionPda(expected.multisig, idxBig);
  const expectedPropPda = proposalPda(expected.multisig, idxBig);

  const squadsIxs = view.topInstructions
    .filter(ix => ix.programId === SQUADS_PROGRAM_ID && ix.data)
    .map(ix => ({ ...ix, name: squadsInstructionName(ix.data) }));

  const vtc = squadsIxs.find(ix => ix.name === 'vault_transaction_create');
  const pc = squadsIxs.find(ix => ix.name === 'proposal_create');
  const bundledApp = squadsIxs.find(ix => ix.name === 'proposal_approve');

  if (!vtc) errors.push('missing Squads vault_transaction_create instruction');
  if (!pc) errors.push('missing Squads proposal_create instruction');

  let decodedInner = null;
  let matchedAction = null;

  if (vtc) {
    if (vtc.accounts[0] !== expected.multisig) errors.push(`vault_transaction_create multisig ${vtc.accounts[0]} != ${expected.multisig}`);
    if (vtc.accounts[1] !== expectedTxPda) errors.push(`vault_transaction_create transaction PDA ${vtc.accounts[1]} != ${expectedTxPda} (proposal #${expected.proposalIndex})`);
    if (vtc.accounts[2] !== expected.signer) errors.push(`vault_transaction_create creator ${vtc.accounts[2]} != ${expected.signer}`);
    try {
      const parsed = parseVaultTransactionCreateData(vtc.data);
      if (parsed.vaultIndex !== expected.vaultIndex) {
        errors.push(`vaultIndex ${parsed.vaultIndex} != expected ${expected.vaultIndex}`);
      }
      decodedInner = decodeInnerVaultMessage(parsed.transactionMessage, {
        vault: expected.vault,
        lookupTables: expected.lookupTables ?? [],
      });

      const targetKind = expected.phase === 'open' ? 'perp.open' : 'perp.close';
      const venueActions = decodedInner.actions.filter(a => a.kind === targetKind && a.venue === expected.venue);
      if (venueActions.length === 0) {
        // Fallback check for Percolator bilateral decode if context-less decoder returned unknown
        if (expected.venue === 'percolator') {
          const direct = decodedInner.instructions.map(ix => decodePercolator(ix)).filter(Boolean);
          venueActions.push(...direct.filter(a => a.kind === targetKind));
        }
      }
      if (venueActions.length === 0) {
        errors.push(`inner message has no decoded ${targetKind} action for venue ${expected.venue} (found: ${decodedInner.actions.map(a => a.kind).join(', ') || 'none'})`);
      } else {
        matchedAction = venueActions[0];
        if (matchedAction.market !== expected.market) {
          errors.push(`decoded market ${matchedAction.market} != expected ${expected.market}`);
        }
        if (matchedAction.side !== expected.side) {
          errors.push(`decoded side ${matchedAction.side} != expected ${expected.side}`);
        }
        if (expected.positionAccount && matchedAction.account !== expected.positionAccount) {
          errors.push(`decoded position account ${matchedAction.account} != expected ${expected.positionAccount}`);
        }
        if (expected.phase === 'open') {
          const sizeVal = matchedAction.sizeUsd ?? matchedAction.sizeBase;
          if (!sizeVal || compare(sizeVal, '0') <= 0) {
            errors.push('decoded perp.open has missing or non-positive size');
          }
          if (expected.expectedOpenSizeUsd && matchedAction.sizeUsd && compare(matchedAction.sizeUsd, expected.expectedOpenSizeUsd) !== 0) {
            errors.push(`decoded open sizeUsd ${matchedAction.sizeUsd} != expected ${expected.expectedOpenSizeUsd}`);
          }
          if (expected.expectedOpenSizeBase && matchedAction.sizeBase && compare(matchedAction.sizeBase, expected.expectedOpenSizeBase) !== 0) {
            errors.push(`decoded open sizeBase ${matchedAction.sizeBase} != expected ${expected.expectedOpenSizeBase}`);
          }
        }
      }

      // Verify expected venue program id is invoked inside the inner message
      if (expected.venueProgramId && !decodedInner.instructions.some(ix => ix.programId === expected.venueProgramId)) {
        errors.push(`inner message does not target venue program ${expected.venueProgramId}`);
      }
    } catch (e) {
      errors.push(`failed to decode vault_transaction_create inner message: ${e.message}`);
    }
  }

  if (pc) {
    if (pc.accounts[0] !== expected.multisig) errors.push(`proposal_create multisig ${pc.accounts[0]} != ${expected.multisig}`);
    if (pc.accounts[1] !== expectedPropPda) errors.push(`proposal_create proposal PDA ${pc.accounts[1]} != ${expectedPropPda}`);
    if (pc.accounts[2] !== expected.signer) errors.push(`proposal_create creator ${pc.accounts[2]} != ${expected.signer}`);
    try {
      const pcArgs = parseProposalCreateData(pc.data);
      if (pcArgs.transactionIndex !== idxBig) {
        errors.push(`proposal_create transactionIndex ${pcArgs.transactionIndex} != expected ${expected.proposalIndex}`);
      }
    } catch (e) {
      errors.push(`failed to parse proposal_create args: ${e.message}`);
    }
  }

  if (expected.bundledApprove) {
    if (!bundledApp) {
      errors.push('bundledApprove=true declared, but create tx contains no Squads proposal_approve instruction');
    } else {
      if (bundledApp.accounts[0] !== expected.multisig) errors.push(`bundled proposal_approve multisig ${bundledApp.accounts[0]} != ${expected.multisig}`);
      if (bundledApp.accounts[1] !== expected.signer) errors.push(`bundled proposal_approve member ${bundledApp.accounts[1]} != ${expected.signer}`);
      if (bundledApp.accounts[2] !== expectedPropPda) errors.push(`bundled proposal_approve proposal PDA ${bundledApp.accounts[2]} != ${expectedPropPda}`);
    }
  }

  const code = errors.some(e => e.includes('proposal #') || e.includes('transactionIndex') || e.includes('proposal PDA'))
    ? 'PROPOSAL_INDEX_MISMATCH'
    : 'CREATE_DECODE_MISMATCH';

  return {
    ok: errors.length === 0,
    ...(errors.length ? { code } : {}),
    errors,
    decodedAction: matchedAction,
    innerInstructions: decodedInner?.instructions ?? [],
    bundledApproved: Boolean(bundledApp && bundledApp.accounts[0] === expected.multisig && bundledApp.accounts[1] === expected.signer && bundledApp.accounts[2] === expectedPropPda),
  };
}

/**
 * Verifies a `proposal_approve` transaction against expected multisig, proposalIndex, and member signer.
 */
export function verifyApproveTransaction(tx, expected) {
  const view = extractRpcTxView(tx);
  const errors = [];
  if (view.err !== null) {
    return { ok: false, code: 'TX_FAILED', errors: [`approve tx failed on chain: ${JSON.stringify(view.err)}`] };
  }
  if (!view.signers.includes(expected.signer)) {
    errors.push(`expected approver ${expected.signer} did not sign tx`);
  }

  const expectedPropPda = proposalPda(expected.multisig, BigInt(expected.proposalIndex));
  const approveIx = view.topInstructions.find(
    ix => ix.programId === SQUADS_PROGRAM_ID && ix.data && squadsInstructionName(ix.data) === 'proposal_approve',
  );
  if (!approveIx) {
    return { ok: false, code: 'APPROVE_DECODE_MISMATCH', errors: ['missing Squads proposal_approve instruction'] };
  }

  if (approveIx.accounts[0] !== expected.multisig) {
    errors.push(`proposal_approve multisig ${approveIx.accounts[0]} != ${expected.multisig}`);
  }
  if (approveIx.accounts[1] !== expected.signer) {
    errors.push(`proposal_approve member ${approveIx.accounts[1]} != ${expected.signer}`);
  }
  if (approveIx.accounts[2] !== expectedPropPda) {
    errors.push(`proposal_approve targets proposal PDA ${approveIx.accounts[2]}, expected ${expectedPropPda} (proposal #${expected.proposalIndex})`);
  }

  const code = errors.some(e => e.includes('proposal PDA')) ? 'PROPOSAL_INDEX_MISMATCH' : 'APPROVE_DECODE_MISMATCH';
  return { ok: errors.length === 0, ...(errors.length ? { code } : {}), errors };
}

/**
 * Verifies a `vault_transaction_execute` transaction against expected multisig, proposalIndex,
 * executor signer, venue program CPI, and (when provided) exact inner instruction match against create.
 * For Jupiter, returns the exact `positionPda` and `requestPda` created by the execute CPI.
 */
export function verifyExecuteTransaction(tx, expected) {
  const view = extractRpcTxView(tx);
  const errors = [];
  if (view.err !== null) {
    return { ok: false, code: 'TX_FAILED', errors: [`execute tx failed on chain: ${JSON.stringify(view.err)}`] };
  }
  if (!view.signers.includes(expected.signer)) {
    errors.push(`expected executor ${expected.signer} did not sign tx`);
  }

  const idxBig = BigInt(expected.proposalIndex);
  const expectedTxPda = transactionPda(expected.multisig, idxBig);
  const expectedPropPda = proposalPda(expected.multisig, idxBig);

  const execIx = view.topInstructions.find(
    ix => ix.programId === SQUADS_PROGRAM_ID && ix.data && squadsInstructionName(ix.data) === 'vault_transaction_execute',
  );
  if (!execIx) {
    return { ok: false, code: 'EXECUTE_DECODE_MISMATCH', errors: ['missing Squads vault_transaction_execute instruction'] };
  }

  if (execIx.accounts[0] !== expected.multisig) errors.push(`vault_transaction_execute multisig ${execIx.accounts[0]} != ${expected.multisig}`);
  if (execIx.accounts[1] !== expectedPropPda) errors.push(`vault_transaction_execute proposal PDA ${execIx.accounts[1]} != ${expectedPropPda} (proposal #${expected.proposalIndex})`);
  if (execIx.accounts[2] !== expectedTxPda) errors.push(`vault_transaction_execute transaction PDA ${execIx.accounts[2]} != ${expectedTxPda} (proposal #${expected.proposalIndex})`);
  if (execIx.accounts[3] !== expected.signer) errors.push(`vault_transaction_execute member ${execIx.accounts[3]} != ${expected.signer}`);

  const innerIxs = view.innerByOuter.get(execIx.index) ?? [];
  const venueInner = innerIxs.filter(ix => ix.programId === expected.venueProgramId);
  if (venueInner.length === 0) {
    errors.push(`vault_transaction_execute did not CPI-invoke venue program ${expected.venueProgramId}`);
  }

  // Verify every inner instruction decoded from create actually executed with identical programId, accounts & data
  if (Array.isArray(expected.expectedInnerInstructions) && expected.expectedInnerInstructions.length > 0) {
    for (const planned of expected.expectedInnerInstructions) {
      const plannedB64 = planned.dataB64;
      const plannedPubkeys = planned.keys.map(k => k.pubkey);
      const matched = innerIxs.some(cpi =>
        cpi.programId === planned.programId &&
        cpi.data !== null &&
        Buffer.from(cpi.data).toString('base64') === plannedB64 &&
        cpi.accounts.length === plannedPubkeys.length &&
        cpi.accounts.every((a, i) => a === plannedPubkeys[i]),
      );
      if (!matched) {
        errors.push(`execute CPI instructions do not match create inner instruction for program ${planned.programId}`);
      }
    }
  }

  let requestPda = null;
  let positionPda = null;
  if (expected.venue === 'jupiter' && venueInner.length > 0) {
    // Jupiter createIncreasePositionMarketRequest / createDecreasePositionMarketRequest account layout:
    // 0: owner (vault), 4: position PDA, 5: positionRequest PDA
    const reqCpi = venueInner.find(ix => ix.accounts.length === 16);
    if (!reqCpi) {
      errors.push('Jupiter execute CPI does not contain a 16-account market request instruction');
    } else {
      if (reqCpi.accounts[0] !== expected.vault) {
        errors.push(`Jupiter request owner ${reqCpi.accounts[0]} != vault ${expected.vault}`);
      }
      positionPda = reqCpi.accounts[4];
      requestPda = reqCpi.accounts[5];
      if (expected.positionAccount && positionPda !== expected.positionAccount) {
        errors.push(`Jupiter execute CPI position ${positionPda} != expected ${expected.positionAccount}`);
      }
    }
  }

  const code = errors.some(e => e.includes('proposal #') || e.includes('proposal PDA') || e.includes('transaction PDA'))
    ? 'PROPOSAL_INDEX_MISMATCH'
    : 'EXECUTE_DECODE_MISMATCH';

  return {
    ok: errors.length === 0,
    ...(errors.length ? { code } : {}),
    errors,
    requestPda,
    positionPda,
  };
}

/**
 * Verifies a Jupiter keeper fill transaction (`open.keeperFill` or `close.keeperFill`):
 * 1. `classifyKeeperTransaction` from `@opensquadron/venue-jupiter` classifies it as `'filled'`
 *    for the EXACT `(requestPda, positionPda)` created by the corresponding `execute` CPI.
 * 2. The matching fill instruction's account 0 (`keeper`) is a required outer signer, matches
 *    `expected.signer`, and is NOT a squadron member, vault, or multisig (external venue keeper).
 * 3. No squadron member or vault co-signs the keeper fill transaction.
 * 4. Account references match pinned Jupiter Perpetuals & Pool (and vault owner on decrease).
 * 5. If `allowedKeepers` is provided, `keeper` is in the allow-list.
 */
export function verifyJupiterKeeperFill(tx, expected) {
  const view = extractRpcTxView(tx);
  const errors = [];
  if (view.err !== null) {
    return { ok: false, code: 'TX_FAILED', errors: [`keeper fill tx failed on chain: ${JSON.stringify(view.err)}`] };
  }

  const isOpen = expected.phase === 'open';
  const verdict = classifyKeeperTransaction(tx, expected.requestPda, expected.positionPda, isOpen);
  if (!verdict || verdict.kind !== 'filled') {
    const code = verdict?.kind === 'refunded' ? 'KEEPER_FILL_REFUNDED' : 'KEEPER_ORDER_MISMATCH';
    const detail = verdict?.kind === 'refunded'
      ? `keeper refunded instead of filling (${verdict.reason})`
      : `transaction did not execute Jupiter ${isOpen ? 'increase' : 'decrease'} fill for request ${expected.requestPda} / position ${expected.positionPda}`;
    return { ok: false, code, errors: [detail] };
  }

  const fillDiscs = isOpen ? JUPITER_INCREASE_FILL_DISCS : JUPITER_DECREASE_FILL_DISCS;
  const allIxs = [
    ...view.topInstructions,
    ...[...view.innerByOuter.values()].flat(),
  ];
  const fillIx = allIxs.find(ix =>
    ix.programId === JUPITER_PROGRAM_ID &&
    matchesDisc(ix.data, fillDiscs) &&
    ix.accounts.includes(JUPITER_POOL) &&
    ix.accounts.includes(expected.requestPda) &&
    ix.accounts.includes(expected.positionPda),
  );
  if (!fillIx) {
    return { ok: false, code: 'KEEPER_ORDER_MISMATCH', errors: ['matching Jupiter fill instruction not found'] };
  }

  const keeperKey = fillIx.accounts[0];
  if (!keeperKey || !view.signers.includes(keeperKey)) {
    errors.push(`fill instruction keeper account ${keeperKey} is not a required outer signer`);
  }
  if (keeperKey !== expected.signer) {
    errors.push(`fill instruction keeper ${keeperKey} != recorded signer ${expected.signer}`);
  }
  if (!view.signers.includes(expected.signer)) {
    errors.push(`recorded keeper signer ${expected.signer} did not sign tx`);
  }

  const forbiddenSigners = new Set([expected.multisig, expected.vault, ...(expected.squadronMembers ?? [])]);
  if (forbiddenSigners.has(keeperKey) || view.signers.some(s => forbiddenSigners.has(s))) {
    errors.push(`non-keeper fill: squadron member/vault signed keeper fill (${keeperKey})`);
  }
  if (expected.allowedKeepers && expected.allowedKeepers.size > 0 && !expected.allowedKeepers.has(keeperKey)) {
    errors.push(`non-keeper fill: signer ${keeperKey} is not in allowed keeper set`);
  }

  // Pin Jupiter Perpetuals PDA & Pool & owner (on decrease).
  // Exact positional checks apply to increase_position4 / decrease_position4; internal-swap/tpsl
  // variants verify account membership of the same pinned accounts.
  const isIncrease4 = matchesDisc(fillIx.data, [JUPITER_INCREASE_FILL_DISCS[0]]);
  const isDecrease4 = matchesDisc(fillIx.data, [JUPITER_DECREASE_FILL_DISCS[0]]);
  if (isOpen) {
    if (isIncrease4) {
      if (fillIx.accounts[1] !== JUPITER_PERPETUALS_PDA) errors.push(`increase fill perpetuals ${fillIx.accounts[1]} != ${JUPITER_PERPETUALS_PDA}`);
      if (fillIx.accounts[2] !== JUPITER_POOL) errors.push(`increase fill pool ${fillIx.accounts[2]} != ${JUPITER_POOL}`);
      if (fillIx.accounts[3] !== expected.requestPda) errors.push(`increase fill request ${fillIx.accounts[3]} != ${expected.requestPda}`);
      if (fillIx.accounts[5] !== expected.positionPda) errors.push(`increase fill position ${fillIx.accounts[5]} != ${expected.positionPda}`);
    } else if (!fillIx.accounts.includes(JUPITER_PERPETUALS_PDA)) {
      errors.push(`increase fill missing perpetuals PDA ${JUPITER_PERPETUALS_PDA}`);
    }
  } else {
    if (isDecrease4) {
      if (fillIx.accounts[1] !== expected.vault) errors.push(`decrease fill owner ${fillIx.accounts[1]} != vault ${expected.vault}`);
      if (fillIx.accounts[3] !== JUPITER_PERPETUALS_PDA) errors.push(`decrease fill perpetuals ${fillIx.accounts[3]} != ${JUPITER_PERPETUALS_PDA}`);
      if (fillIx.accounts[4] !== JUPITER_POOL) errors.push(`decrease fill pool ${fillIx.accounts[4]} != ${JUPITER_POOL}`);
      if (fillIx.accounts[5] !== expected.requestPda) errors.push(`decrease fill request ${fillIx.accounts[5]} != ${expected.requestPda}`);
      if (fillIx.accounts[7] !== expected.positionPda) errors.push(`decrease fill position ${fillIx.accounts[7]} != ${expected.positionPda}`);
    } else {
      if (!fillIx.accounts.includes(expected.vault)) errors.push(`decrease fill missing vault owner ${expected.vault}`);
      if (!fillIx.accounts.includes(JUPITER_PERPETUALS_PDA)) errors.push(`decrease fill missing perpetuals PDA ${JUPITER_PERPETUALS_PDA}`);
    }
  }

  const code = errors.some(e => e.includes('non-keeper') || e.includes('keeper account'))
    ? 'NON_KEEPER_FILL'
    : 'KEEPER_ORDER_MISMATCH';

  return { ok: errors.length === 0, ...(errors.length ? { code } : {}), errors, keeper: keeperKey };
}
