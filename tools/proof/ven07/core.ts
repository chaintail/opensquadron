/**
 * Product-path helpers for VEN-07b: live Phoenix Perps deposit -> open -> close -> withdraw
 * (plus sweep of vault USDC and reclaimed Squads rent back to the rig key) on the R1 Squads v4
 * multisig using OpenSquadron's own packages:
 *   @opensquadron/venue-phoenix, @opensquadron/squads, @opensquadron/solana,
 *   @opensquadron/txcheck, @opensquadron/decode, @opensquadron/risk, @opensquadron/contracts.
 *
 * No @sqds/multisig import appears in this module or in live.ts.
 */
import { createHash } from 'node:crypto';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import {
  NATIVE_MINT,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
} from '@solana/spl-token';
import type {
  AccountInfo,
  Address,
  AssetRef,
  DecodedAction,
  Exact,
  InnerPlan,
  Ix,
  PreparedTx,
  ProposalStatus,
  ReadOptions,
  RiskFlag,
  Rpc,
  SignIntent,
  SquadronSnapshot,
  U64,
  VerifiedRead,
} from '@opensquadron/contracts';
import {
  createDecoderRegistry,
  decodeInstructions,
  decompileStoredMessage,
  describe,
} from '@opensquadron/decode';
import type { DecodeContext, Description } from '@opensquadron/decode';
import { multiply, quantize } from '@opensquadron/risk';
import {
  associatedTokenAddress,
  signingLookupTable,
  TOKEN_PROGRAM,
} from '@opensquadron/solana';
import type { Clock, ClockRead } from '@opensquadron/solana';
import {
  decodeSquadsAccount,
  proposalStatus,
  squadronSnapshot,
} from '@opensquadron/squads';
import {
  decodeTransactionAccount,
  encodeVaultMessage,
  proposalPda,
  sha256Hex,
  SQUADS_PROGRAM_ID,
  transactionPda,
  vaultPda,
  verifyPrepared,
} from '@opensquadron/txcheck';
import type { CheckedTx, TxCheckResult, TxRefusal } from '@opensquadron/txcheck';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_USDC_MINT,
  PhoenixWriteError,
  SYSTEM_PROGRAM_ID,
  decodePhoenixInstructions,
  decodeSplTokenAccount,
  phoenixTraderAddress,
  web3ToIx,
} from '@opensquadron/venue-phoenix';

/** Public, keyless mainnet endpoints only. */
export const PUBLIC_ENDPOINTS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
] as const);

export const WSOL_MINT: Address = NATIVE_MINT.toBase58();

/** R1 squadron and Phoenix trader identities recorded in proof/rig.json and proof/gates/x1a.json. */
export const R1 = Object.freeze({
  multisig: '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi' as Address,
  vault: '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J' as Address,
  vaultIndex: 0,
  rig: 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY' as Address,
  traderPda: phoenixTraderAddress('72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J', 0, 0),
  vaultUsdcAta: associatedTokenAddress(
    '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J',
    PHOENIX_USDC_MINT,
    TOKEN_PROGRAM,
  ),
  vaultPhoenixAta: associatedTokenAddress(
    '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J',
    PHOENIX_CANONICAL_MINT,
    TOKEN_PROGRAM,
  ),
  rigUsdcAta: associatedTokenAddress(
    'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY',
    PHOENIX_USDC_MINT,
    TOKEN_PROGRAM,
  ),
  rigWsolAta: associatedTokenAddress(
    'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY',
    WSOL_MINT,
    TOKEN_PROGRAM,
  ),
  threshold: 1,
  timeLockSec: 0,
});

/** Binding real-funds spending caps for VEN-07b (from the rig key). */
export const CAPS = Object.freeze({
  peakRigSolLamports: 40_000_000n, // 0.04 SOL peak at any moment
  peakRigUsdcRaw: 5_500_000n, // 5.5 USDC peak at any moment
  finalRigSolLamports: 10_000_000n, // 0.01 SOL net outflow at end
  finalRigUsdcRaw: 100_000n, // 0.10 USDC net outflow at end
  maxPriorityFeeLamports: 20_000n, // 20,000 lamports per transaction
  depositUsdcRaw: 5_000_000n, // 5 USDC
  depositUsdcExact: '5' as Exact,
  targetSizeBase: '0.01' as Exact, // 1 SOL base lot
  slippageBps: 300, // 3% slippage band
});

export type SigningRpc = Rpc & { readClock(o?: ReadOptions): Promise<ClockRead> };

export interface BalanceSnapshot {
  rigLamports: string;
  rigUsdcRaw: string;
  rigWsolLamports: string | null;
  vaultLamports: string;
  vaultUsdcRaw: string;
  vaultPhoenixRaw: string | null;
  vaultPhoenixLamports: string | null;
  vaultPhoenixDelegate: Address | null;
  slots: number[];
}

export interface WordingLineSet {
  key: string;
  title: string;
  lines: string[];
}

export interface VerifySummary {
  ok: boolean;
  action?: string;
  purpose?: string;
  size?: number;
  version?: 'legacy' | 0;
  feePayer?: Address;
  signers?: Address[];
  squadsInstructions?: string[];
  preludePrograms?: Address[];
  computeBudget?: CheckedTx['computeBudget'];
  refusal?: TxRefusal;
}

export interface SigningCheckResult {
  endpoints: [string, string];
  slot: number;
  minContextSlot: number;
  multisig: Address;
  index: U64;
  proposalPda: Address;
  transactionPda: Address;
  vaultIndex: number;
  vault: Address;
  status: ProposalStatus;
  stale: boolean;
  statusAt: number;
  executableAt?: number;
  threshold: number;
  timeLockSec: number;
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  lookupTables: {
    declared: Address[];
    validated: boolean;
    count: number;
  };
  clock: {
    match: boolean;
    endpoints: [string, string];
    slots: [number, number];
    clock: Clock;
  };
  readVerified: VerifiedRead;
  decoderUsed: 'phoenix-sequence' | 'core-registry';
  compiledFlagNormalizationApplied: boolean;
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
  payload: Uint8Array;
  payloadHash: string;
  transactionAccount: Uint8Array;
  transactionAccountHash: string;
}

export interface AnnotatedSignature {
  signature: string;
  programId: Address;
  signer: Address;
  expectedError: null | string | Record<string, unknown>;
  expectedErrorName?: string;
}

export function sha256Buffer(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(b64, 'base64'));
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let out = '';
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)]! + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out || '1';
}

export function decodeBase58(text: string): Uint8Array {
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) throw new Error(`Invalid base58 character: ${ch}`);
    value = value * 58n + BigInt(digit);
  }
  const out: number[] = [];
  while (value > 0n) {
    out.push(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const ch of text) {
    if (ch !== '1') break;
    out.push(0);
  }
  return Uint8Array.from(out.reverse());
}

/** Exact decimal notional targeting 1.5x one SOL base lot (0.015 SOL) so floor(notional / lotUsd) == 1 base lot. */
export function computeOneLotNotionalUsd(markPriceUsd: Exact): Exact {
  return quantize(multiply(markPriceUsd, '0.015'), { places: 2, rounding: 'ceil' });
}

/** Compiles an InnerPlan into Squads compact vault message bytes (same logic as apps/web). */
export function compileVaultMessage(plan: InnerPlan, vault: Address): Uint8Array {
  if (plan.lookupTables.length > 0) {
    throw new Error('Unexpected lookup tables in Phoenix/sweep inner plan');
  }
  const instructions = plan.instructions.map(
    (ix) =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({
          pubkey: new PublicKey(k.pubkey),
          isSigner: k.isSigner,
          isWritable: k.isWritable,
        })),
        data: Buffer.from(ix.dataB64, 'base64'),
      }),
  );
  const message = new TransactionMessage({
    payerKey: new PublicKey(vault),
    recentBlockhash: PublicKey.default.toBase58(),
    instructions,
  }).compileToV0Message();
  const numSigners = message.header.numRequiredSignatures;
  return encodeVaultMessage({
    numSigners,
    numWritableSigners: numSigners - message.header.numReadonlySignedAccounts,
    numWritableNonSigners:
      message.staticAccountKeys.length - numSigners - message.header.numReadonlyUnsignedAccounts,
    accountKeys: message.staticAccountKeys.map((k) => k.toBase58()),
    instructions: message.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accountIndexes: [...ix.accountKeyIndexes],
      data: Uint8Array.from(ix.data),
    })),
    addressTableLookups: [],
  });
}

export function defaultDecodeContext(): DecodeContext {
  const usdc: AssetRef = { mint: PHOENIX_USDC_MINT, symbol: 'USDC', decimals: 6 };
  const phUsd: AssetRef = { mint: PHOENIX_CANONICAL_MINT, symbol: 'PhUSD', decimals: 6 };
  const wsol: AssetRef = { mint: WSOL_MINT, symbol: 'WSOL', decimals: 9 };
  return {
    assets: new Map<Address, AssetRef>([
      [PHOENIX_USDC_MINT, usdc],
      [PHOENIX_CANONICAL_MINT, phUsd],
      [WSOL_MINT, wsol],
    ]),
    tokenAccounts: new Map<Address, AssetRef>([
      [R1.vaultUsdcAta, usdc],
      [R1.rigUsdcAta, usdc],
      [R1.vaultPhoenixAta, phUsd],
      [R1.rigWsolAta, wsol],
    ]),
  };
}

export function toWording(actions: readonly DecodedAction[]): WordingLineSet[] {
  return actions.map((action) => {
    const d: Description = describe(action);
    return { key: d.key, title: d.title, lines: [...d.lines] };
  });
}

/**
 * Normalizes Solana/Squads message-compilation privilege promotions on decompiled Phoenix
 * instructions so packages/venue-phoenix's strict `keyMatches(..., isWritable=false)` checks can
 * decode stored Squads VaultTransactions without relaxing any pubkey, program ID, account position,
 * or instruction data check.
 *
 * Specifically:
 * - Squads compiles every vault message with `payerKey = vault`, so `vault` (`staticAccountKeys[0]`)
 *   is promoted to `{ isSigner: true, isWritable: true }` across every instruction.
 * - In `buildDeposit`, `EmberDeposit` writes `PHOENIX_CANONICAL_MINT`, so Solana promotes
 *   `PHOENIX_CANONICAL_MINT` in `CreateAssociatedTokenAccount` (`keys[3]`) to `isWritable: true`.
 *
 * Tracked as a change request against packages/venue-phoenix/src/write/decode.ts:38-47,90,106,156,190,236-237,308.
 */
export function normalizeCompiledPhoenixFlags(instructions: readonly Ix[], vault: Address): Ix[] {
  return instructions.map((ix) => {
    const keys = ix.keys.map((k) => ({ ...k }));
    if (ix.programId === PHOENIX_ETERNAL_PROGRAM_ID && keys[3]?.pubkey === vault && keys[3].isSigner) {
      keys[3] = { ...keys[3], isWritable: false };
    } else if (ix.programId === PHOENIX_EMBER_PROGRAM_ID && keys[0]?.pubkey === vault && keys[0].isSigner) {
      keys[0] = { ...keys[0], isWritable: false };
    } else if (ix.programId === TOKEN_PROGRAM) {
      const data = fromBase64(ix.dataB64);
      const ownerIdx = data[0] === 4 ? 2 : data[0] === 13 ? 3 : -1;
      if (ownerIdx >= 0 && keys[ownerIdx]?.pubkey === vault && keys[ownerIdx]!.isSigner) {
        keys[ownerIdx] = { ...keys[ownerIdx]!, isWritable: false };
      }
    } else if (ix.programId === ASSOCIATED_TOKEN_PROGRAM_ID && keys.length === 6) {
      if (keys[0]?.pubkey === vault && keys[2]?.pubkey === vault) {
        keys[2] = { ...keys[2], isSigner: false, isWritable: false };
      }
      if (keys[3]?.pubkey === PHOENIX_CANONICAL_MINT && !keys[3].isSigner) {
        keys[3] = { ...keys[3], isWritable: false };
      }
    }
    return { ...ix, keys };
  });
}

/**
 * Decodes an instruction list through the product decoders:
 * - Sequences containing Phoenix Eternal or Ember instructions are decoded by
 *   @opensquadron/venue-phoenix's `decodePhoenixInstructions` (which handles
 *   [EmberDeposit, DepositFunds] and [Approve(EMBER_STATE), WithdrawFunds, EmberWithdraw]
 *   without raising TOKEN_DELEGATE_OR_CLOSE, while flagging any non-Ember delegate).
 *   When `vault` is supplied (compiled Squads message), also records whether raw
 *   `decodePhoenixInstructions` rejected Squads's promoted vault/mint flags and applies
 *   `normalizeCompiledPhoenixFlags` before calling `decodePhoenixInstructions`.
 * - Non-Phoenix sequences (such as the post-withdraw sweep) are decoded by
 *   @opensquadron/decode's `createDecoderRegistry()`.
 * - Every resulting DecodedAction is rendered through @opensquadron/decode's `describe()`.
 */
export function decodePlanActions(
  instructions: readonly Ix[],
  context: DecodeContext = defaultDecodeContext(),
  options: { compiledVault?: Address } = {},
): {
  decoderUsed: 'phoenix-sequence' | 'core-registry';
  compiledFlagNormalizationApplied: boolean;
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
} {
  const isPhoenixSequence = instructions.some(
    (ix) => ix.programId === PHOENIX_ETERNAL_PROGRAM_ID || ix.programId === PHOENIX_EMBER_PROGRAM_ID,
  );
  if (isPhoenixSequence) {
    const raw = decodePhoenixInstructions(instructions);
    if (
      options.compiledVault &&
      raw.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')
    ) {
      const normalized = decodePhoenixInstructions(
        normalizeCompiledPhoenixFlags(instructions, options.compiledVault),
      );
      return {
        decoderUsed: 'phoenix-sequence',
        compiledFlagNormalizationApplied: true,
        actions: normalized.actions,
        flags: normalized.flags,
        wording: toWording(normalized.actions),
      };
    }
    return {
      decoderUsed: 'phoenix-sequence',
      compiledFlagNormalizationApplied: false,
      actions: raw.actions,
      flags: raw.flags,
      wording: toWording(raw.actions),
    };
  }
  const result = decodeInstructions(instructions, context, createDecoderRegistry());
  return {
    decoderUsed: 'core-registry',
    compiledFlagNormalizationApplied: false,
    actions: result.actions,
    flags: result.flags,
    wording: toWording(result.actions),
  };
}

export function decodeVaultPayload(
  payload: Uint8Array,
  tables: readonly AddressLookupTableAccount[] = [],
  context: DecodeContext = defaultDecodeContext(),
  compiledVault?: Address,
): {
  decoderUsed: 'phoenix-sequence' | 'core-registry';
  compiledFlagNormalizationApplied: boolean;
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
} {
  const instructions = decompileStoredMessage(payload, { encoding: 'compact', lookupTables: tables });
  return decodePlanActions(instructions, context, compiledVault ? { compiledVault } : {});
}

function sameEndpoints(a: readonly string[], b: readonly string[]): boolean {
  const norm = (list: readonly string[]) => list.map((e) => e.replace(/\/+$/, '')).sort().join('\n');
  return norm(a) === norm(b);
}

/**
 * Runs the product signing-path checks before voting, executing, or closing a proposal:
 *   1. Two-endpoint readVerified of [multisig, proposal, transaction]
 *   2. Local PDA derivation & account identity verification
 *   3. Lookup table two-endpoint readVerified + signingLookupTable validation
 *   4. Stored payload decompile (@opensquadron/decode) + decode + wording table rendering
 *   5. Two-endpoint readClock under the Clock agreement rule
 */
export async function runSigningChecks(
  rpc: SigningRpc,
  multisig: Address,
  index: U64,
  options: {
    commitment?: 'confirmed' | 'finalized';
    forbidTokenDelegateFlag?: boolean;
  } = {},
): Promise<SigningCheckResult> {
  const commitment = options.commitment ?? 'finalized';
  const i = BigInt(index);
  const propPda = proposalPda(multisig, i);
  const txPda = transactionPda(multisig, i);

  const result = await rpc.readVerified([multisig, propPda, txPda], { commitment });
  const rawEndpoints: [string, string] = [result.read.endpoints[0] ?? '', result.read.endpoints[1] ?? ''];
  if (!result.read.match) throw new Error('Signing check STOP: two-endpoint readVerified mismatch');
  if (!rawEndpoints[0] || !rawEndpoints[1] || rawEndpoints[0] === rawEndpoints[1]) {
    throw new Error('Signing check STOP: endpoints are not distinct');
  }
  const [mInfo, pInfo, tInfo] = result.accounts;
  if (!mInfo || !pInfo || !tInfo) {
    throw new Error('Signing check STOP: multisig, proposal, or transaction account missing');
  }
  if (mInfo.address !== multisig || pInfo.address !== propPda || tInfo.address !== txPda) {
    throw new Error('Signing check STOP: returned account addresses do not match requested PDAs');
  }

  const minContextSlot = Math.min(...result.read.accounts.map((a) => a.slot));
  const tBytes = fromBase64(tInfo.dataB64);
  const tx = decodeTransactionAccount(tBytes);
  if (tx.kind !== 'vault') throw new Error(`Signing check STOP: expected vault transaction, got ${tx.kind}`);
  if (tx.multisig !== multisig || tx.index !== i) {
    throw new Error('Signing check STOP: transaction account belongs to another proposal');
  }

  const snapshot = squadronSnapshot(mInfo, [], [0], []);
  const p = decodeSquadsAccount(pInfo, 'Proposal');
  if (p.multisig.toBase58() !== multisig || p.transactionIndex.toString() !== index) {
    throw new Error('Signing check STOP: proposal account belongs to another proposal');
  }
  const status = proposalStatus(p, snapshot, tx.kind);

  const lookups = tx.message.addressTableLookups.map((l) => l.accountKey);
  let tables: AddressLookupTableAccount[] = [];
  if (lookups.length > 0) {
    const t = await rpc.readVerified(lookups, { commitment, minContextSlot });
    if (!t.read.match) throw new Error('Signing check STOP: lookup-table readVerified mismatch');
    if (!sameEndpoints(t.read.endpoints, rawEndpoints)) {
      throw new Error('Signing check STOP: lookup tables read from different endpoint pair');
    }
    tables = lookups.map((address, k) => signingLookupTable(t.accounts[k], address));
  }

  const derivedVault = vaultPda(multisig, tx.vaultIndex);
  const decoded = decodeVaultPayload(tx.payload, tables, defaultDecodeContext(), derivedVault);
  if (decoded.actions.length === 0) throw new Error('Signing check STOP: decoded action list is empty');
  if (decoded.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')) {
    throw new Error('Signing check STOP: inner message decoded to UNKNOWN_PROGRAM');
  }
  if (
    options.forbidTokenDelegateFlag &&
    decoded.flags.some((f) => f.code === 'TOKEN_DELEGATE_OR_CLOSE')
  ) {
    throw new Error('Signing check STOP: Phoenix proposal raised TOKEN_DELEGATE_OR_CLOSE');
  }

  const clockRead = await rpc.readClock({ commitment, minContextSlot });
  if (!sameEndpoints(clockRead.read.endpoints, rawEndpoints)) {
    throw new Error('Signing check STOP: Clock read from different endpoint pair');
  }
  if (!clockRead.read.match || !clockRead.clock) {
    throw new Error('Signing check STOP: Clock disagreement between endpoints');
  }

  const endpoints: [string, string] = [
    rawEndpoints[0].replace(/\/+$/, ''),
    rawEndpoints[1].replace(/\/+$/, ''),
  ];
  const clockEndpoints: [string, string] = [
    clockRead.read.endpoints[0]!.replace(/\/+$/, ''),
    clockRead.read.endpoints[1]!.replace(/\/+$/, ''),
  ];

  return {
    endpoints,
    slot: Math.max(...result.read.accounts.map((a) => a.slot)),
    minContextSlot,
    multisig,
    index,
    proposalPda: propPda,
    transactionPda: txPda,
    vaultIndex: tx.vaultIndex,
    vault: vaultPda(multisig, tx.vaultIndex),
    status: status.status,
    stale: status.stale,
    statusAt: status.statusAt,
    ...(status.executableAt !== undefined ? { executableAt: status.executableAt } : {}),
    threshold: status.threshold,
    timeLockSec: snapshot.timeLockSec,
    approved: p.approved.map((k) => k.toBase58()),
    rejected: p.rejected.map((k) => k.toBase58()),
    cancelled: p.cancelled.map((k) => k.toBase58()),
    lookupTables: {
      declared: lookups,
      validated: true,
      count: tables.length,
    },
    clock: {
      match: clockRead.read.match,
      endpoints: clockEndpoints,
      slots: clockRead.read.slots,
      clock: clockRead.clock,
    },
    readVerified: {
      match: result.read.match,
      endpoints,
      accounts: result.read.accounts,
    },
    decoderUsed: decoded.decoderUsed,
    compiledFlagNormalizationApplied: decoded.compiledFlagNormalizationApplied,
    actions: decoded.actions,
    flags: decoded.flags,
    wording: decoded.wording,
    payload: tx.payload,
    payloadHash: sha256Hex(tx.payload),
    transactionAccount: tBytes,
    transactionAccountHash: sha256Hex(tBytes),
  };
}

export function summarizeVerifyResult(result: TxCheckResult): VerifySummary {
  if (!result.ok) {
    return { ok: false, refusal: result.refusal };
  }
  const tx = result.tx;
  return {
    ok: true,
    action: tx.action,
    purpose: tx.purpose,
    size: tx.size,
    version: tx.version,
    feePayer: tx.feePayer,
    signers: tx.signers,
    squadsInstructions: tx.squads.map((s) => s.name),
    preludePrograms: tx.prelude.map((p) => p.programId),
    computeBudget: tx.computeBudget,
  };
}

export function verifyVaultCreate(
  prepared: PreparedTx,
  creatorKey: Address,
  multisig: Address,
  vaultIndex: number,
  index: U64,
  vaultMessage: Uint8Array,
): {
  intent: SignIntent;
  verifyPreparedResult: VerifySummary;
  decodedFromChecked: {
    decoderUsed: 'phoenix-sequence' | 'core-registry';
    compiledFlagNormalizationApplied: boolean;
    actions: DecodedAction[];
    flags: RiskFlag[];
    wording: WordingLineSet[];
  };
  checkedBytes: Uint8Array;
} {
  const intent: SignIntent = {
    action: 'vault.create',
    multisig,
    vaultIndex,
    transactionIndex: index,
    payloadHash: sha256Hex(vaultMessage),
  };
  const vp = verifyPrepared(prepared, creatorKey, intent, {
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  if (!vp.ok) {
    throw new Error(`verifyPrepared refused vault.create: ${vp.refusal.code}: ${vp.refusal.detail}`);
  }
  const createIx = vp.tx.squads.find((s) => s.name === 'vault_transaction_create');
  const message =
    createIx?.decoded.name === 'vault_transaction_create'
      ? createIx.decoded.args.transactionMessage
      : undefined;
  if (!message) throw new Error('Checked vault.create carries no vault_transaction_create message');
  const decodedFromChecked = decodeVaultPayload(
    message,
    [],
    defaultDecodeContext(),
    vaultPda(multisig, vaultIndex),
  );
  return {
    intent,
    verifyPreparedResult: summarizeVerifyResult(vp),
    decodedFromChecked,
    checkedBytes: vp.tx.bytes,
  };
}

export function verifyMemberAction(
  prepared: PreparedTx,
  memberKey: Address,
  action: 'approve' | 'execute' | 'close',
  signingRead: SigningCheckResult,
): {
  intent: SignIntent;
  verifyPreparedResult: VerifySummary;
  checkedBytes: Uint8Array;
} {
  const intent: SignIntent = {
    action,
    multisig: signingRead.multisig,
    vaultIndex: signingRead.vaultIndex,
    transactionIndex: signingRead.index,
    payloadHash: signingRead.payloadHash,
  };
  const vp = verifyPrepared(prepared, memberKey, intent, {
    transactionAccount: signingRead.transactionAccount,
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  if (!vp.ok) {
    throw new Error(
      `verifyPrepared refused ${action} for ${memberKey}: ${vp.refusal.code}: ${vp.refusal.detail}`,
    );
  }
  return {
    intent,
    verifyPreparedResult: summarizeVerifyResult(vp),
    checkedBytes: vp.tx.bytes,
  };
}

function messageSliceOfWire(wire: Uint8Array): Uint8Array {
  let count = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = wire[i++];
    if (b === undefined) throw new Error('Empty serialized transaction');
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return wire.subarray(i + 64 * count);
}

/** Signs the verified bytes and confirms the message bytes are untouched and fee payer signed. */
export function signCheckedBytes(
  checkedBytes: Uint8Array,
  signer: Keypair,
): { signedBytes: Uint8Array; signedB64: string; signature: string } {
  const tx = VersionedTransaction.deserialize(checkedBytes);
  tx.sign([signer]);
  const signedBytes = tx.serialize();
  const a = messageSliceOfWire(checkedBytes);
  const b = messageSliceOfWire(signedBytes);
  if (a.length !== b.length || a.some((x, idx) => x !== b[idx])) {
    throw new Error('Signed transaction message differs from verified bytes');
  }
  const sig0 = tx.signatures[0];
  if (!sig0 || sig0.length !== 64 || !sig0.some((x) => x !== 0)) {
    throw new Error('Fee payer signature missing after signing');
  }
  return {
    signedBytes,
    signedB64: toBase64(signedBytes),
    signature: encodeBase58(sig0),
  };
}

/** Verifies R1 matches proof/rig.json (1-of-1 rig multisig, timeLock 0, rentCollector = vault). */
export function assertR1Squadron(snapshot: SquadronSnapshot): void {
  if (snapshot.multisig !== R1.multisig) {
    throw new Error(`Unexpected multisig ${snapshot.multisig}`);
  }
  if (snapshot.threshold !== R1.threshold) {
    throw new Error(`Expected threshold ${R1.threshold}, got ${snapshot.threshold}`);
  }
  if (snapshot.timeLockSec !== R1.timeLockSec) {
    throw new Error(`Expected timeLockSec ${R1.timeLockSec}, got ${snapshot.timeLockSec}`);
  }
  if (snapshot.configAuthority !== null) {
    throw new Error(`Expected autonomous multisig (configAuthority null), got ${snapshot.configAuthority}`);
  }
  if (snapshot.rentCollector !== R1.vault) {
    throw new Error(`Expected rentCollector ${R1.vault}, got ${String(snapshot.rentCollector)}`);
  }
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (vault0 !== R1.vault) {
    throw new Error(`Expected vault 0 ${R1.vault}, got ${String(vault0)}`);
  }
  if (snapshot.members.length !== 1) {
    throw new Error(`Expected 1 R1 member, got ${snapshot.members.length}`);
  }
  const m = snapshot.members[0]!;
  if (m.key !== R1.rig || !m.initiate || !m.vote || !m.execute) {
    throw new Error(`R1 member mismatch: ${JSON.stringify(m)}`);
  }
}

/**
 * Builds the post-withdraw sweep inner plan:
 *   1. TransferChecked all vault USDC -> rig USDC ATA
 *   2. CloseAccount empty vault Phoenix-token ATA -> vault (returns Phoenix-ATA rent to vault)
 *   3. SystemProgram.transfer reclaimed Squads SOL rent from vault -> rig WSOL ATA
 *      (uses rigWsolAta rather than rig directly because packages/squads and packages/txcheck
 *       forbid the outer signer/member from appearing in vault_transaction_execute remaining accounts).
 */
export function buildSweepPlan(params: {
  vault: Address;
  vaultIndex: number;
  vaultUsdcAta: Address;
  rigUsdcAta: Address;
  usdcAmountRaw: bigint;
  vaultPhoenixAta: Address | null;
  rigWsolAta: Address | null;
  reclaimSolLamports: bigint;
}): InnerPlan {
  const ixs: Ix[] = [];
  const vaultPk = new PublicKey(params.vault);
  if (params.usdcAmountRaw > 0n) {
    ixs.push(
      web3ToIx(
        createTransferCheckedInstruction(
          new PublicKey(params.vaultUsdcAta),
          new PublicKey(PHOENIX_USDC_MINT),
          new PublicKey(params.rigUsdcAta),
          vaultPk,
          params.usdcAmountRaw,
          6,
        ),
      ),
    );
  }
  if (params.vaultPhoenixAta) {
    ixs.push(
      web3ToIx(
        createCloseAccountInstruction(
          new PublicKey(params.vaultPhoenixAta),
          vaultPk,
          vaultPk,
        ),
      ),
    );
  }
  if (params.reclaimSolLamports > 0n && params.rigWsolAta) {
    if (params.reclaimSolLamports > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('Reclaim lamports exceeds safe range');
    }
    ixs.push(
      web3ToIx(
        SystemProgram.transfer({
          fromPubkey: vaultPk,
          toPubkey: new PublicKey(params.rigWsolAta),
          lamports: Number(params.reclaimSolLamports),
        }),
      ),
    );
  }
  if (ixs.length === 0) {
    throw new Error('Sweep plan has no instructions');
  }
  const decoded = decodePlanActions(ixs);
  if (decoded.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')) {
    throw new Error('Sweep plan decoded to UNKNOWN_PROGRAM');
  }
  return {
    vaultIndex: params.vaultIndex,
    instructions: ixs,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decoded.actions,
  };
}

/** Enforces the peak in-flight spending cap from the rig key before any send. */
export function checkPeakCap(
  currentLamports: bigint,
  currentUsdcRaw: bigint,
  nextMaxLamports: bigint,
  nextMaxUsdcRaw: bigint,
): void {
  if (nextMaxLamports < 0n || nextMaxUsdcRaw < 0n) {
    throw new Error('Negative spending bound');
  }
  const projectedSol = currentLamports + nextMaxLamports;
  const projectedUsdc = currentUsdcRaw + nextMaxUsdcRaw;
  if (projectedSol > CAPS.peakRigSolLamports) {
    throw new Error(
      `CAP_PEAK_SOL_EXCEEDED: projected rig SOL outflow ${projectedSol} lamports > cap ${CAPS.peakRigSolLamports}`,
    );
  }
  if (projectedUsdc > CAPS.peakRigUsdcRaw) {
    throw new Error(
      `CAP_PEAK_USDC_EXCEEDED: projected rig USDC outflow ${projectedUsdc} raw > cap ${CAPS.peakRigUsdcRaw}`,
    );
  }
}

/** Enforces the end-of-task net outflow cap from the rig key. */
export function checkFinalCap(netLamports: bigint, netUsdcRaw: bigint): void {
  if (netLamports > CAPS.finalRigSolLamports) {
    throw new Error(
      `CAP_FINAL_SOL_EXCEEDED: net rig SOL outflow ${netLamports} lamports > cap ${CAPS.finalRigSolLamports}`,
    );
  }
  if (netUsdcRaw > CAPS.finalRigUsdcRaw) {
    throw new Error(
      `CAP_FINAL_USDC_EXCEEDED: net rig USDC outflow ${netUsdcRaw} raw > cap ${CAPS.finalRigUsdcRaw}`,
    );
  }
}

/**
 * Retries a Phoenix builder call when rapidly-mutating global exchange accounts
 * (GlobalConfiguration, GTI, ATB, PerpAssetMap) transiently fail two-endpoint byte-for-byte
 * readVerified because the two public RPC endpoints are 1+ slots apart.
 * Never bypasses readVerified: the builder only succeeds once both endpoints match byte-for-byte.
 */
export async function withExchangeVerifyRetry<T>(
  label: string,
  operation: () => Promise<T>,
  options: { maxAttempts?: number; delayMs?: number; onRetry?: (attempt: number, message: string) => void } = {},
): Promise<{ result: T; retries: number }> {
  const maxAttempts = options.maxAttempts ?? 10;
  const delayMs = options.delayMs ?? 1_500;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await operation();
      return { result, retries: attempt - 1 };
    } catch (err) {
      const isMismatch =
        err instanceof PhoenixWriteError && err.code === 'endpointMismatch';
      if (!isMismatch || attempt === maxAttempts) {
        throw err;
      }
      options.onRetry?.(attempt, `${label}: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`withExchangeVerifyRetry exhausted for ${label}`);
}

export function splTokenAmount(account: AccountInfo | null): string {
  if (!account) return '0';
  return decodeSplTokenAccount(account).amount.toString();
}

export function splTokenDelegate(account: AccountInfo | null): Address | null {
  if (!account) return null;
  return decodeSplTokenAccount(account).delegate;
}

export function annotateTx(
  signature: string,
  programId: Address,
  signer: Address,
  expectedError: null | string | Record<string, unknown> = null,
): AnnotatedSignature {
  return { signature, programId, signer, expectedError };
}

export {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_USDC_MINT,
  SQUADS_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM,
};
