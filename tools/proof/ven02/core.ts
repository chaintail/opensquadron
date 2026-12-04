/**
 * Product-path helpers for VEN-02b: live Jupiter Perps open -> keeper fill -> close proof
 * on the rehearsal Squads v4 multisig using only OpenSquadron packages:
 *   @opensquadron/venue-jupiter, @opensquadron/squads, @opensquadron/solana,
 *   @opensquadron/txcheck, @opensquadron/decode, @opensquadron/contracts.
 *
 * No @sqds/multisig import appears in this module or in live.ts.
 */
import { createHash } from 'node:crypto';
import {
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import type {
  AccountInfo,
  Address,
  DecodedAction,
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
  decodeStoredMessage,
  decompileStoredMessage,
  describe,
} from '@opensquadron/decode';
import type { Description } from '@opensquadron/decode';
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
  checkProposalOnly,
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
  decode as decodeJupiter,
  JUPITER_CUSTODIES,
  JUPITER_POOL,
  JUPITER_PROGRAM_ID,
} from '@opensquadron/venue-jupiter';

export const SYSTEM_PROGRAM_ID: Address = '11111111111111111111111111111111';
export const USDC_MINT: Address = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Rehearsal squadron addresses recorded in proof/rig.json and proof/rig-keys.json. */
export const REHEARSAL = Object.freeze({
  multisig: '87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt' as Address,
  vault: 'H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE' as Address,
  vaultIndex: 0,
  vaultUsdcAta: associatedTokenAddress(
    'H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE',
    USDC_MINT,
    TOKEN_PROGRAM,
  ),
  rig: 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY' as Address,
  rigUsdcAta: associatedTokenAddress(
    'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY',
    USDC_MINT,
    TOKEN_PROGRAM,
  ),
  voter1: 'Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1' as Address,
  voter2: 'EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH' as Address,
  agent: 'GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa' as Address,
  threshold: 2,
  timeLockSec: 60,
});

/** Binding real-funds caps for VEN-02b. */
export const CAPS = Object.freeze({
  rigMaxSolLamports: 30_000_000n, // 0.03 SOL net outflow from rig key
  rigMaxUsdcRaw: 0n,
  vaultMaxSolLossLamports: 20_000_000n, // 0.02 SOL net loss on rehearsal vault
  vaultMaxUsdcLossRaw: 500_000n, // 0.50 USDC net loss on rehearsal vault
  maxPriorityFeeLamports: 20_000n, // 20,000 lamports per tx
});

export const PUBLIC_ENDPOINTS = Object.freeze([
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com',
]);

export const KEYED_ENDPOINT_LABEL = 'keyed endpoint';

export type SigningRpc = Rpc & { readClock(o?: ReadOptions): Promise<ClockRead> };

export interface BalanceSnapshot {
  rigLamports: string;
  rigUsdcRaw: string;
  vaultLamports: string;
  vaultUsdcRaw: string;
  voter1Lamports: string;
  voter2Lamports: string;
  agentLamports: string;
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

/** Replaces any keyed/secret RPC URL (or URL with query parameters) with the safe label. */
export function redactEndpoint(endpoint: string, keyedUrl?: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return trimmed;
  if (keyedUrl) {
    const cleanKeyed = keyedUrl.trim().replace(/\/+$/, '');
    const keyedBase = cleanKeyed.split('?')[0] ?? cleanKeyed;
    const cleanTarget = trimmed.replace(/\/+$/, '');
    if (cleanTarget === cleanKeyed || cleanTarget.startsWith(`${keyedBase}?`) || cleanTarget === keyedBase) {
      return KEYED_ENDPOINT_LABEL;
    }
  }
  if (/[?&](?:api[-_]?key|access_token|token|secret)=/i.test(trimmed) || /helius/i.test(trimmed)) {
    return KEYED_ENDPOINT_LABEL;
  }
  return trimmed.replace(/\/+$/, '');
}

/** Deeply redacts any keyed endpoint strings before persisting logs, receipts, state, or proof files. */
export function sanitizeDeep<T>(value: T, keyedUrl?: string): T {
  if (typeof value === 'string') {
    let out: string = value;
    if (keyedUrl) {
      const cleanKeyed = keyedUrl.trim();
      const base = cleanKeyed.split('?')[0] ?? cleanKeyed;
      const query = cleanKeyed.includes('?') ? cleanKeyed.slice(cleanKeyed.indexOf('?')) : '';
      if (cleanKeyed) out = out.split(cleanKeyed).join(KEYED_ENDPOINT_LABEL);
      if (cleanKeyed.endsWith('/')) out = out.split(cleanKeyed.slice(0, -1)).join(KEYED_ENDPOINT_LABEL);
      else out = out.split(`${cleanKeyed}/`).join(KEYED_ENDPOINT_LABEL);
      if (base && out.includes(base)) out = out.split(base).join(KEYED_ENDPOINT_LABEL);
      if (query && out.includes(query)) out = out.split(query).join('');
    }
    if (/[?&](?:api[-_]?key|access_token|token|secret)=[A-Za-z0-9_-]{8,}/i.test(out)) {
      out = out.replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactEndpoint(url, keyedUrl));
    }
    return out as T;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, keyedUrl)) as T;
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) result[k] = sanitizeDeep(v, keyedUrl);
    return result as T;
  }
  return value;
}

/** Compiles an InnerPlan into Squads compact vault message bytes (same logic as apps/web). */
export function compileVaultMessage(plan: InnerPlan, vault: Address): Uint8Array {
  if (plan.lookupTables.length > 0) {
    throw new Error('Unexpected lookup tables in Jupiter inner plan');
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

export function jupiterDecoderRegistry() {
  return createDecoderRegistry().register(JUPITER_PROGRAM_ID, (ix) => {
    const action = decodeJupiter(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
}

export function toWording(actions: readonly DecodedAction[]): WordingLineSet[] {
  return actions.map((action) => {
    const d: Description = describe(action);
    return { key: d.key, title: d.title, lines: [...d.lines] };
  });
}

export function decodePlanActions(instructions: readonly Ix[]): {
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
} {
  const result = decodeInstructions(instructions, {}, jupiterDecoderRegistry());
  return { actions: result.actions, flags: result.flags, wording: toWording(result.actions) };
}

export function decodeVaultPayload(
  payload: Uint8Array,
  tables: readonly AddressLookupTableAccount[] = [],
): {
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
} {
  const instructions = decompileStoredMessage(payload, { encoding: 'compact', lookupTables: tables });
  return decodePlanActions(instructions);
}

export function decodeCompactVaultMessage(payload: Uint8Array): {
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
} {
  const result = decodeStoredMessage(payload, {
    encoding: 'compact',
    registry: jupiterDecoderRegistry(),
  });
  return { actions: result.actions, flags: result.flags, wording: toWording(result.actions) };
}

function sameEndpoints(a: readonly string[], b: readonly string[]): boolean {
  const norm = (list: readonly string[]) => list.map((e) => e.replace(/\/+$/, '')).sort().join('\n');
  return norm(a) === norm(b);
}

/**
 * Runs the exact signing-path checks that apps/web performs after the security fixes
 * (apps/web/src/features/sign/engine.ts):
 *   1. Two-endpoint readVerified of [multisig, proposal, transaction]
 *   2. Local PDA derivation & account identity verification
 *   3. Lookup table two-endpoint readVerified + signingLookupTable validation
 *   4. Stored payload decode + plain-words wording table rendering
 *   5. Two-endpoint readClock under the Clock agreement rule
 */
export async function runSigningChecks(
  rpc: SigningRpc,
  multisig: Address,
  index: U64,
  options: { commitment?: 'confirmed' | 'finalized'; keyedUrl?: string } = {},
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

  const snapshot = squadronSnapshot(mInfo, [], [0], [REHEARSAL.agent]);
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

  const decoded = decodeVaultPayload(tx.payload, tables);
  if (decoded.actions.length === 0) throw new Error('Signing check STOP: decoded action list is empty');
  if (decoded.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')) {
    throw new Error('Signing check STOP: inner message decoded to UNKNOWN_PROGRAM');
  }

  const clockRead = await rpc.readClock({ commitment, minContextSlot });
  if (!sameEndpoints(clockRead.read.endpoints, rawEndpoints)) {
    throw new Error('Signing check STOP: Clock read from different endpoint pair');
  }
  if (!clockRead.read.match || !clockRead.clock) {
    throw new Error('Signing check STOP: Clock disagreement between endpoints');
  }

  const redactedEndpoints: [string, string] = [
    redactEndpoint(rawEndpoints[0], options.keyedUrl),
    redactEndpoint(rawEndpoints[1], options.keyedUrl),
  ];
  const redactedClockEndpoints: [string, string] = [
    redactEndpoint(clockRead.read.endpoints[0], options.keyedUrl),
    redactEndpoint(clockRead.read.endpoints[1], options.keyedUrl),
  ];

  return {
    endpoints: redactedEndpoints,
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
      endpoints: redactedClockEndpoints,
      slots: clockRead.read.slots,
      clock: clockRead.clock,
    },
    readVerified: {
      match: result.read.match,
      endpoints: redactedEndpoints,
      accounts: result.read.accounts,
    },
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

export function verifyAgentCreate(
  prepared: PreparedTx,
  agentKey: Address,
  multisig: Address,
  vaultIndex: number,
  index: U64,
  vaultMessage: Uint8Array,
): {
  intent: SignIntent;
  verifyPreparedResult: VerifySummary;
  proposalOnlyResult: VerifySummary;
  decodedFromChecked: { actions: DecodedAction[]; flags: RiskFlag[]; wording: WordingLineSet[] };
  checkedBytes: Uint8Array;
} {
  const intent: SignIntent = {
    action: 'vault.create',
    multisig,
    vaultIndex,
    transactionIndex: index,
    payloadHash: sha256Hex(vaultMessage),
  };
  const opts = { maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports };
  const vp = verifyPrepared(prepared, agentKey, intent, opts);
  const po = checkProposalOnly(prepared, agentKey, intent, opts);
  if (!vp.ok) {
    throw new Error(`verifyPrepared refused agent create: ${vp.refusal.code}: ${vp.refusal.detail}`);
  }
  if (!po.ok) {
    throw new Error(`checkProposalOnly refused agent create: ${po.refusal.code}: ${po.refusal.detail}`);
  }
  const createIx = vp.tx.squads.find((s) => s.name === 'vault_transaction_create');
  const message =
    createIx?.decoded.name === 'vault_transaction_create'
      ? createIx.decoded.args.transactionMessage
      : undefined;
  if (!message) throw new Error('Checked agent create carries no vault_transaction_create message');
  const decodedFromChecked = decodeCompactVaultMessage(message);
  return {
    intent,
    verifyPreparedResult: summarizeVerifyResult(vp),
    proposalOnlyResult: summarizeVerifyResult(po),
    decodedFromChecked,
    checkedBytes: vp.tx.bytes,
  };
}

export function verifyMemberAction(
  prepared: PreparedTx,
  memberKey: Address,
  action: 'approve' | 'execute',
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

/** Verifies rehearsal squadron matches proof/rig.json before any transaction is sent. */
export function assertRehearsalSquadron(snapshot: SquadronSnapshot): void {
  if (snapshot.multisig !== REHEARSAL.multisig) {
    throw new Error(`Unexpected multisig ${snapshot.multisig}`);
  }
  if (snapshot.threshold !== REHEARSAL.threshold) {
    throw new Error(`Expected threshold ${REHEARSAL.threshold}, got ${snapshot.threshold}`);
  }
  if (snapshot.timeLockSec !== REHEARSAL.timeLockSec) {
    throw new Error(`Expected timeLockSec ${REHEARSAL.timeLockSec}, got ${snapshot.timeLockSec}`);
  }
  if (snapshot.configAuthority !== null) {
    throw new Error(`Expected autonomous multisig (configAuthority null), got ${snapshot.configAuthority}`);
  }
  if (snapshot.rentCollector !== REHEARSAL.vault) {
    throw new Error(`Expected rentCollector ${REHEARSAL.vault}, got ${String(snapshot.rentCollector)}`);
  }
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (vault0 !== REHEARSAL.vault) {
    throw new Error(`Expected vault 0 ${REHEARSAL.vault}, got ${String(vault0)}`);
  }
  const byKey = new Map(snapshot.members.map((m) => [m.key, m]));
  if (snapshot.members.length !== 3) {
    throw new Error(`Expected 3 rehearsal members, got ${snapshot.members.length}`);
  }
  for (const voter of [REHEARSAL.voter1, REHEARSAL.voter2]) {
    const m = byKey.get(voter);
    if (!m || !m.initiate || !m.vote || !m.execute) {
      throw new Error(`Voter ${voter} missing expected full permissions`);
    }
  }
  const agent = byKey.get(REHEARSAL.agent);
  if (!agent || !agent.initiate || agent.vote || agent.execute) {
    throw new Error(`Agent ${REHEARSAL.agent} is not Initiate-only`);
  }
}

export function checkRigCap(currentNetOutflowLamports: bigint, nextMaxLamports: bigint): void {
  if (nextMaxLamports < 0n) throw new Error('Negative rig bound');
  const projected = currentNetOutflowLamports + nextMaxLamports;
  if (projected > CAPS.rigMaxSolLamports) {
    throw new Error(
      `RIG_CAP_EXCEEDED: projected net rig outflow ${projected} lamports exceeds cap ${CAPS.rigMaxSolLamports}`,
    );
  }
}

export function checkVaultLossCap(
  initialVaultLamports: bigint,
  initialVaultUsdcRaw: bigint,
  currentVaultLamports: bigint,
  currentVaultUsdcRaw: bigint,
  options: { positionClosed: boolean; nextMaxSolLamports?: bigint },
): void {
  const solLoss = initialVaultLamports - currentVaultLamports + (options.nextMaxSolLamports ?? 0n);
  if (solLoss > CAPS.vaultMaxSolLossLamports) {
    throw new Error(
      `VAULT_SOL_CAP_EXCEEDED: projected vault SOL loss ${solLoss} lamports exceeds cap ${CAPS.vaultMaxSolLossLamports}`,
    );
  }
  if (options.positionClosed) {
    const usdcLoss = initialVaultUsdcRaw - currentVaultUsdcRaw;
    if (usdcLoss > CAPS.vaultMaxUsdcLossRaw) {
      throw new Error(
        `VAULT_USDC_CAP_EXCEEDED: vault USDC loss ${usdcLoss} raw exceeds cap ${CAPS.vaultMaxUsdcLossRaw}`,
      );
    }
  }
}

export function anchorDiscriminator(name: string): Uint8Array {
  return createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
}

export const JUPITER_KEEPER_DISCRIMINATORS = Object.freeze({
  increasePosition4: anchorDiscriminator('increase_position4'),
  decreasePosition4: anchorDiscriminator('decrease_position4'),
  closePositionRequest3: anchorDiscriminator('close_position_request3'),
});

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function tokenAccountAmount(account: AccountInfo | null): string {
  if (!account) return '0';
  const buf = Buffer.from(account.dataB64, 'base64');
  if (buf.length < 72) throw new Error(`Invalid token account data length ${buf.length}`);
  return buf.readBigUInt64LE(64).toString();
}

export function solShortPositionPda(vault: Address): Address {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from('position'),
      new PublicKey(vault).toBuffer(),
      new PublicKey(JUPITER_POOL).toBuffer(),
      new PublicKey(JUPITER_CUSTODIES.SOL).toBuffer(),
      new PublicKey(JUPITER_CUSTODIES.USDC).toBuffer(),
      Buffer.from([2]), // Short
    ],
    new PublicKey(JUPITER_PROGRAM_ID),
  );
  return pda.toBase58();
}

export function annotateTx(
  signature: string,
  programId: Address,
  signer: Address,
  expectedError: null | string | Record<string, unknown> = null,
): AnnotatedSignature {
  return { signature, programId, signer, expectedError };
}

export { SQUADS_PROGRAM_ID, JUPITER_PROGRAM_ID };
