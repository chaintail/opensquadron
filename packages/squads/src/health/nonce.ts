/**
 * Durable-nonce evidence for check H6. Pre-signing leaves no chain trace until submission, so three
 * independent detections feed one finding: the signature history of each proposal, nonce accounts a
 * member can use, and inner messages that create, authorize or withdraw nonce accounts.
 */
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import { types } from '@sqds/multisig';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, U64 } from '@opensquadron/contracts';

export const SYSTEM_PROGRAM_ID: Address = '11111111111111111111111111111111';
const NONCE_ACCOUNT_SIZE = 80;

export type NonceOp = 'advance' | 'withdraw' | 'initialize' | 'authorize';
const OPS: Record<number, NonceOp> = { 4: 'advance', 5: 'withdraw', 6: 'initialize', 7: 'authorize' };

export interface NonceAccountRef {
  address: Address;
  authority: Address;
  /** The stored nonce value; a transaction that uses it as its blockhash is a durable-nonce transaction. */
  nonce: string;
}
export interface NonceSignatureHit {
  proposalIndex: U64;
  signature: string;
  reason: 'advanceNonceFirst' | 'nonceBlockhash';
}
export interface NonceEvidence {
  /** Nonce accounts whose authority is a member of the multisig. */
  accounts?: { found: NonceAccountRef[] };
  /** Result of the per-proposal signature scan. */
  signatures?: { proposalsScanned: number; hits: NonceSignatureHit[] };
}

/** The shape of a chain transaction the scan needs, independent of any RPC client. */
export interface ChainTransaction {
  recentBlockhash: string;
  instructions: { programId: Address; dataB64: string }[];
}
/** Signature history for one address. Implemented by the production RPC client or by a test double. */
export interface HealthHistory {
  signaturesFor(address: Address, limit: number): Promise<{ signature: string; failed: boolean }[]>;
  transaction(signature: string): Promise<ChainTransaction | null>;
}

function u32le(bytes: Uint8Array): number | null {
  if (bytes.length < 4) return null;
  return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
}

/** Nonce operations present in a Squads inner message, in instruction order. */
export function nonceOpsInMessage(innerMessageB64: string): NonceOp[] {
  const [message] = types.transactionMessageBeet.deserialize(Buffer.from(innerMessageB64, 'base64'));
  const keys = message.accountKeys.map((k: PublicKey) => k.toBase58());
  const ops: NonceOp[] = [];
  for (const ix of message.instructions) {
    if (keys[ix.programIdIndex] !== SYSTEM_PROGRAM_ID) continue;
    const tag = u32le(Uint8Array.from(ix.data));
    const op = tag === null ? undefined : OPS[tag];
    if (op) ops.push(op);
  }
  return ops;
}

/** Proposals whose inner message touches a nonce account. Messages that do not decode are reported by index. */
export function innerNonceHits(proposals: ProposalView[]): { hits: { proposalIndex: U64; ops: NonceOp[] }[]; undecodable: U64[] } {
  const hits: { proposalIndex: U64; ops: NonceOp[] }[] = [];
  const undecodable: U64[] = [];
  for (const p of proposals) {
    if (p.innerMessageB64 === undefined) continue;
    try {
      const ops = nonceOpsInMessage(p.innerMessageB64);
      if (ops.length > 0) hits.push({ proposalIndex: p.index, ops });
    } catch {
      undecodable.push(p.index);
    }
  }
  return { hits, undecodable };
}

/** Decode a nonce account. Returns null for an account that is not an initialized System nonce. */
export function parseNonceAccount(info: AccountInfo): NonceAccountRef | null {
  if (info.owner !== SYSTEM_PROGRAM_ID) return null;
  const data = Buffer.from(info.dataB64, 'base64');
  if (data.length !== NONCE_ACCOUNT_SIZE) return null;
  if (data.readUInt32LE(4) !== 1) return null; // 0 is uninitialized
  return {
    address: info.address,
    authority: new PublicKey(data.subarray(8, 40)).toBase58(),
    nonce: new PublicKey(data.subarray(40, 72)).toBase58(),
  };
}

/**
 * Nonce accounts a member can use: System accounts of 80 bytes whose authority (at offset 8) is the member.
 * The positive case needs a live endpoint; recorded inputs cover the decoding.
 */
export async function findMemberNonceAccounts(rpc: Rpc, members: Address[], options: ReadOptions = {}): Promise<NonceAccountRef[]> {
  const found = new Map<Address, NonceAccountRef>();
  for (const member of members) {
    const accounts = await rpc.getProgramAccounts(SYSTEM_PROGRAM_ID, [
      { dataSize: NONCE_ACCOUNT_SIZE },
      { memcmp: { offset: 8, bytesB58: member } },
    ], options);
    for (const account of accounts) {
      const ref = parseNonceAccount(account);
      if (ref && ref.authority === member) found.set(ref.address, ref);
    }
  }
  return [...found.values()].sort((a, b) => a.address.localeCompare(b.address));
}

/** Decode a wire transaction (base64) into the fields the scan reads. */
export function parseWireTransaction(txB64: string): ChainTransaction {
  const message = VersionedTransaction.deserialize(Buffer.from(txB64, 'base64')).message;
  const keys = message.staticAccountKeys;
  return {
    recentBlockhash: message.recentBlockhash,
    instructions: message.compiledInstructions.map(ix => ({
      programId: keys[ix.programIdIndex]?.toBase58() ?? '',
      dataB64: Buffer.from(ix.data).toString('base64'),
    })),
  };
}

/** True when instruction 0 is System AdvanceNonceAccount. */
export function advancesNonceFirst(tx: ChainTransaction): boolean {
  const first = tx.instructions[0];
  if (!first || first.programId !== SYSTEM_PROGRAM_ID) return false;
  return u32le(Uint8Array.from(Buffer.from(first.dataB64, 'base64'))) === 4;
}

export interface ScanOptions {
  /** Signatures inspected per proposal account, newest first. Default 25. */
  perProposal?: number;
  /** Stored nonce values of known nonce accounts; a transaction using one as its blockhash is flagged. */
  nonceValues?: string[];
}

/** Walk the signature history of each proposal account and flag durable-nonce transactions. */
export async function scanProposalSignatures(history: HealthHistory, proposals: ProposalView[], options: ScanOptions = {}): Promise<{ proposalsScanned: number; hits: NonceSignatureHit[] }> {
  const limit = options.perProposal ?? 25;
  const values = new Set(options.nonceValues ?? []);
  const hits: NonceSignatureHit[] = [];
  for (const p of proposals) {
    for (const entry of await history.signaturesFor(p.pdas.proposal, limit)) {
      const tx = await history.transaction(entry.signature);
      if (!tx) continue;
      if (advancesNonceFirst(tx)) hits.push({ proposalIndex: p.index, signature: entry.signature, reason: 'advanceNonceFirst' });
      else if (values.has(tx.recentBlockhash)) hits.push({ proposalIndex: p.index, signature: entry.signature, reason: 'nonceBlockhash' });
    }
  }
  return { proposalsScanned: proposals.length, hits };
}
