/** H6 describes observed instructions, authority entries and transaction references.
 * None of these establishes approval, pre-signing or the identity of a person. */
import { PublicKey, SYSVAR_RECENT_BLOCKHASHES_PUBKEY, SYSVAR_RENT_PUBKEY, VersionedTransaction } from '@solana/web3.js';
import { SigSchema } from '@opensquadron/contracts';
import { proposalPda, transactionPda, u64, vaultPda } from '../read/pdas.ts';
import { withReadSignal } from '../read/page.ts';
import { types } from '@sqds/multisig';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, U64 } from '@opensquadron/contracts';

export const SYSTEM_PROGRAM_ID: Address = '11111111111111111111111111111111';
const NONCE_ACCOUNT_SIZE = 80;

export type NonceOp = 'advance' | 'withdraw' | 'initialize' | 'authorize';

export interface NonceAccountRef {
  address: Address;
  authority: Address;
  /** A blockhash match is a marker, independent of the transaction’s outcome. */
  nonce: string;
}
export interface NonceSignatureHit {
  proposalIndex: U64;
  signature: string;
  reason: 'advanceNonceFirst' | 'nonceBlockhash';
}
export interface NonceEvidence {
  /** Nonce accounts whose authority is a member of the multisig. */
  accounts?: { found: NonceAccountRef[]; checkedMembers?: Address[] };
  /** Result of the per-proposal signature scan. */
  signatures?: {
    /** Fully checked samples only. Older counts without coverage do not establish completeness. */
    proposalsScanned: number;
    hits: NonceSignatureHit[];
    coverage?: {
      limit: number;
      proposals: Address[];
      references: number;
      inspected: number;
      signers: Address[];
      incomplete: ScanIssue[];
    };
  };
}

type ScanIssue = 'unavailable' | 'invalid' | 'missing' | 'failed' | 'truncated' | 'unsupported';

/** The shape of a chain transaction the scan needs, independent of any RPC client. */
export interface ChainTransaction {
  recentBlockhash: string;
  instructions: { programId: Address; dataB64: string }[];
  /** Supplied by parseWireTransaction. A legacy projection alone cannot establish scope. */
  wire?: { signature: string; keys: Address[]; signers: Address[]; complete: boolean; advance: boolean };
  /** Status from the transaction response, checked separately from the address history. */
  failed?: boolean;
}
/** Signature history for one address. Implemented by the production RPC client or by a test double. */
export interface HealthHistory {
  signaturesFor(address: Address, limit: number, signal?: AbortSignal): Promise<{ signature: string; failed: boolean }[]>;
  transaction(signature: string, signal?: AbortSignal): Promise<ChainTransaction | null>;
}

function u32le(bytes: Uint8Array): number | null {
  if (bytes.length < 4) return null;
  return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
}

export function address(value: Address): boolean {
  try { return typeof value === 'string' && value.length <= 44 && new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

function bytes(encoded: string): Buffer {
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.toString('base64') !== encoded) throw new Error('Invalid base64');
  return data;
}

export function hasProposalScope(p: ProposalView): boolean {
  try {
    return address(p.multisig) && u64(p.index) > 0n && p.read.match === true &&
      p.pdas.proposal === proposalPda(p.multisig, p.index) && p.pdas.transaction === transactionPda(p.multisig, p.index);
  } catch { return false; }
}

const RECENT = SYSVAR_RECENT_BLOCKHASHES_PUBKEY.toBase58();
const RENT = SYSVAR_RENT_PUBKEY.toBase58();

interface Access { key: Address; signer: boolean; writable: boolean }

/** Recognize direct System instructions by their full layout. An unsupported
 * instruction keeps the sample incomplete, even alongside a recognized one. */
function systemOperation(data: Uint8Array, accounts: Access[]): NonceOp | 'transfer' | undefined {
  const [nonce, next, third, fourth, fifth] = accounts;
  if (!nonce?.writable || !next) return;
  switch (u32le(data)) {
    case 2:
      if (data.length === 12 && accounts.length === 2 && nonce.signer && next.writable) return 'transfer';
      break;
    case 4:
      if (data.length === 4 && accounts.length === 3 && next.key === RECENT && third?.signer) return 'advance';
      break;
    case 5:
      if (data.length === 12 && accounts.length === 5 && next.writable && third?.key === RECENT &&
        fourth?.key === RENT && fifth?.signer) return 'withdraw';
      break;
    case 6:
      if (data.length === 36 && accounts.length === 3 && next.key === RECENT && third?.key === RENT) return 'initialize';
      break;
    case 7:
      if (data.length === 36 && accounts.length === 2 && next.signer) return 'authorize';
  }
  return;
}

function inspectInner(encoded: string, vault?: Address): { ops: NonceOp[]; complete: boolean } {
  const raw = bytes(encoded);
  const [message, end] = types.transactionMessageBeet.deserialize(raw);
  if (end !== raw.length || !types.transactionMessageBeet.serialize(message)[0].equals(raw)) throw new Error('Invalid message');
  const keys = message.accountKeys.map((k: PublicKey) => k.toBase58());
  const { numSigners: signers, numWritableSigners, numWritableNonSigners } = message;
  if (!keys.length || keys.length > 256 || new Set(keys).size !== keys.length || signers !== 1 ||
    numWritableSigners !== 1 || numWritableNonSigners > keys.length - signers || (vault !== undefined && keys[0] !== vault)) {
    throw new Error('Invalid message accounts');
  }
  const access = keys.map((key, i) => ({ key, signer: i < signers, writable: i < signers + numWritableNonSigners }));
  const ops: NonceOp[] = [];
  let complete = !message.addressTableLookups.length && message.instructions.length > 0;
  for (const ix of message.instructions) {
    const program = access[ix.programIdIndex];
    const accounts = ix.accountIndexes.map(i => access[i]);
    if (program?.key !== SYSTEM_PROGRAM_ID || program.writable || accounts.some(a => a === undefined)) {
      complete = false;
      continue;
    }
    const op = systemOperation(Uint8Array.from(ix.data), accounts as Access[]);
    if (!op) complete = false;
    else if (op !== 'transfer') ops.push(op);
  }
  return { ops, complete };
}

/** Recognized nonce operations, in instruction order. Absence alone is not a clean result. */
export function nonceOpsInMessage(innerMessageB64: string): NonceOp[] {
  return inspectInner(innerMessageB64).ops;
}

export function innerNonceHits(proposals: ProposalView[]): { hits: { proposalIndex: U64; ops: NonceOp[] }[]; undecodable: U64[] } {
  const hits: { proposalIndex: U64; ops: NonceOp[] }[] = [];
  const undecodable: U64[] = [];
  for (const p of proposals) {
    try {
      if (!hasProposalScope(p)) throw new Error('Invalid proposal');
      if (p.kind === 'config' && p.innerMessageB64 === undefined && !p.actions.some(a => a.kind === 'unknown')) continue;
      if (p.kind !== 'vault' || p.vaultIndex === undefined || !p.innerMessageB64) throw new Error('Missing instructions');
      const { ops, complete } = inspectInner(p.innerMessageB64, vaultPda(p.multisig, p.vaultIndex));
      if (ops.length > 0) hits.push({ proposalIndex: p.index, ops });
      if (!complete || p.actions.some(a => a.kind === 'unknown')) undecodable.push(p.index);
    } catch {
      undecodable.push(p.index);
    }
  }
  return { hits, undecodable };
}

/** Decode an initialized, non-executable System nonce account. */
export function parseNonceAccount(info: AccountInfo): NonceAccountRef | null {
  try {
    if (info.owner !== SYSTEM_PROGRAM_ID || info.executable !== false || !address(info.address) ||
        !Number.isSafeInteger(info.slot) || info.slot < 1 || u64(info.lamports) === 0n) return null;
    const data = bytes(info.dataB64);
    if (data.length !== NONCE_ACCOUNT_SIZE || data.readUInt32LE(0) > 1 || data.readUInt32LE(4) !== 1) return null;
    return {
      address: info.address,
      authority: new PublicKey(data.subarray(8, 40)).toBase58(),
      nonce: new PublicKey(data.subarray(40, 72)).toBase58(),
    };
  } catch { return null; }
}

function memberRecords(rpc: Rpc, member: Address, options: ReadOptions & { signal?: AbortSignal }) {
  return rpc.getProgramAccounts(SYSTEM_PROGRAM_ID, [
    { dataSize: NONCE_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytesB58: member } },
  ], options);
}

/** Compatibility API. A refused member read still rejects. */
export async function findMemberNonceAccounts(rpc: Rpc, members: Address[], options: ReadOptions = {}): Promise<NonceAccountRef[]> {
  const found = new Map<Address, NonceAccountRef>();
  for (const member of members) {
    for (const account of await memberRecords(rpc, member, options)) {
      const ref = parseNonceAccount(account);
      if (ref && ref.authority === member) found.set(ref.address, ref);
    }
  }
  return [...found.values()].sort((a, b) => a.address.localeCompare(b.address));
}

function propagateStop(error: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  const e = error as { name?: string; code?: string } | null;
  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.code === 'ENDPOINT_MISMATCH' ||
    (error instanceof Error && error.message.startsWith('Stop: independent RPC endpoints'))) throw error;
}

function cancellable<T>(signal: AbortSignal | undefined, run: (pending?: AbortSignal) => Promise<T>): Promise<T> {
  return signal ? withReadSignal(signal, run) : run();
}

/** Same request sequence as findMemberNonceAccounts. Preserve completed evidence if
 * a later query is refused. A partial member never counts towards the denominator. */
export async function readMemberNonceEvidence(
  rpc: Rpc, members: Address[], options: ReadOptions & { signal?: AbortSignal } = {},
): Promise<NonNullable<NonceEvidence['accounts']>> {
  const checkedMembers: Address[] = [];
  const found = new Map<Address, NonceAccountRef>();
  options.signal?.throwIfAborted();
  for (const member of members) {
    if (!address(member) || checkedMembers.includes(member)) break;
    try {
      const rows = await cancellable(options.signal, signal =>
        memberRecords(rpc, member, signal ? { ...options, signal } : options));
      options.signal?.throwIfAborted();
      let complete = true;
      for (const row of rows) {
        const ref = parseNonceAccount(row);
        if (!ref || ref.authority !== member || row.slot < (options.minContextSlot ?? 0) || found.has(ref.address)) {
          complete = false;
        } else found.set(ref.address, ref);
      }
      if (complete) checkedMembers.push(member);
    } catch (error) {
      propagateStop(error, options.signal);
      break;
    }
  }
  return { found: [...found.values()].sort((a, b) => a.address.localeCompare(b.address)), checkedMembers };
}

/** Compare the first public 64-byte identifier to the history entry. This is
 * byte equality only. It establishes neither signing intent nor the person's identity. */
function signatureId(signature: Uint8Array): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  if (signature.length !== 64 || !signature.some(Boolean)) throw new Error('Missing signature');
  let n = BigInt('0x' + Buffer.from(signature).toString('hex'));
  let id = '';
  for (; n > 0n; n /= 58n) id = alphabet[Number(n % 58n)]! + id;
  return '1'.repeat(signature.findIndex(Boolean)) + id;
}

/** Read a canonical transaction. Any unresolved or unsupported instructions
 * leave a partial sample. Keep a directly observed marker in that sample. */
export function parseWireTransaction(txB64: string): ChainTransaction {
  const raw = bytes(txB64);
  const tx = VersionedTransaction.deserialize(raw);
  const message = tx.message;
  const keys = message.staticAccountKeys.map(k => k.toBase58());
  const required = message.header.numRequiredSignatures;
  if (!Buffer.from(tx.serialize()).equals(raw) || raw.length > 1232 || new Set(keys).size !== keys.length ||
      !required || required > keys.length || required !== tx.signatures.length ||
      tx.signatures.some(s => !s.some(Boolean)) || message.header.numReadonlySignedAccounts >= required ||
      message.header.numReadonlyUnsignedAccounts > keys.length - required) throw new Error('Invalid transaction');
  const wire = {
    signature: signatureId(tx.signatures[0]!), keys, signers: keys.slice(0, required),
    complete: !message.addressTableLookups.length && message.compiledInstructions.length > 0,
    advance: false,
  };
  const access = keys.map((key, i) => ({ key, signer: i < required, writable: message.isAccountWritable(i) }));
  const instructions = message.compiledInstructions.map((ix, i) => {
    const program = access[ix.programIdIndex];
    const accounts = ix.accountKeyIndexes.map(index => access[index]);
    const op = program?.key === SYSTEM_PROGRAM_ID && !program.signer && !program.writable && accounts.every(Boolean)
      ? systemOperation(ix.data, accounts as Access[]) : undefined;
    if (!op) wire.complete = false;
    if (i === 0 && op === 'advance') wire.advance = true;
    return { programId: program?.key ?? '', dataB64: Buffer.from(ix.data).toString('base64') };
  });
  return { recentBlockhash: message.recentBlockhash, instructions, wire };
}

/** The legacy projection can describe an opcode but cannot establish the
 * referencing transaction. The actual history check requires full wire data. */
export function advancesNonceFirst(tx: ChainTransaction): boolean {
  const first = tx.instructions[0];
  return !!first && first.programId === SYSTEM_PROGRAM_ID && first.dataB64 === 'BAAAAA==' &&
    (!tx.wire || tx.wire.advance);
}

export interface ScanOptions {
  /** Signatures inspected per proposal account, newest first. Default 25. */
  perProposal?: number;
  /** Stored nonce values of known nonce accounts. */
  nonceValues?: string[];
  signal?: AbortSignal;
}

type Scan = NonNullable<NonceEvidence['signatures']>;

/** The address history shows references, including unsuccessful transactions.
 * No instruction or account here establishes that anyone voted. */
export async function scanProposalSignatures(
  history: HealthHistory, proposals: ProposalView[], options: ScanOptions = {},
): Promise<Scan> {
  const limit = options.perProposal ?? 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid signature limit');
  const values = new Set(options.nonceValues ?? []);
  const hits: NonceSignatureHit[] = [];
  const issues = new Set<ScanIssue>();
  const checked: Address[] = [];
  const signers = new Set<Address>();
  let references = 0, inspected = 0, proposalsScanned = 0;
  options.signal?.throwIfAborted();
  for (const p of proposals) {
    if (!hasProposalScope(p) || checked.includes(p.pdas.proposal)) { issues.add('invalid'); continue; }
    checked.push(p.pdas.proposal);
    let complete = true;
    const problem = (issue: ScanIssue) => { complete = false; issues.add(issue); };
    try {
      const rows = await cancellable(options.signal, signal => history.signaturesFor(p.pdas.proposal, limit, signal));
      options.signal?.throwIfAborted();
      if (!Array.isArray(rows) || !rows.length) { problem('missing'); continue; }
      if (rows.length >= limit) problem('truncated');
      const seen = new Set<string>();
      for (const entry of rows.slice(0, limit)) {
        references++;
        if (!SigSchema.safeParse(entry?.signature).success || seen.has(entry.signature)) { problem('invalid'); continue; }
        seen.add(entry.signature);
        const tx = await cancellable(options.signal, signal => history.transaction(entry.signature, signal));
        options.signal?.throwIfAborted();
        if (!tx) { problem('missing'); continue; }
        if (!tx.wire || tx.wire.signature !== entry.signature || !tx.wire.keys.includes(p.pdas.proposal) ||
          !tx.wire.signers.length || !address(tx.recentBlockhash) || tx.recentBlockhash === SYSTEM_PROGRAM_ID) {
          problem('invalid');
          continue;
        }
        inspected++;
        for (const signer of tx.wire.signers) signers.add(signer);
        if (!tx.wire.complete) problem('unsupported');
        if (entry.failed || tx.failed) problem('failed');
        if (typeof entry.failed !== 'boolean' || entry.failed !== tx.failed) problem('invalid');
        if (advancesNonceFirst(tx)) hits.push({ proposalIndex: p.index, signature: entry.signature, reason: 'advanceNonceFirst' });
        else if (values.has(tx.recentBlockhash)) hits.push({ proposalIndex: p.index, signature: entry.signature, reason: 'nonceBlockhash' });
      }
      if (complete) proposalsScanned++;
    } catch (error) {
      propagateStop(error, options.signal);
      problem('unavailable');
      // Keep already observed markers, and stop at the existing failure boundary.
      break;
    }
  }
  return {
    proposalsScanned, hits,
    coverage: { limit, proposals: checked, references, inspected, signers: [...signers], incomplete: [...issues] },
  };
}
