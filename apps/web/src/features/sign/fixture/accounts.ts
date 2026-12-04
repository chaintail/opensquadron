/**
 * Borsh writers for the Squads v4 accounts the local chain serves: Multisig, Proposal,
 * VaultTransaction and the Clock sysvar. The layouts follow the program's account structs; the
 * tests hold each writer to the committed account vectors byte for byte.
 */
import { PublicKey } from "@solana/web3.js";
import { ACCOUNT_DISCRIMINATORS, encodeVaultMessage, sha256Hex } from "@opensquadron/txcheck";
import type { VaultMessage } from "@opensquadron/txcheck";
import type { Address } from "@opensquadron/contracts";

class Writer {
  readonly out: number[] = [];
  u8(n: number) {
    this.out.push(n & 0xff);
  }
  u16(n: number) {
    this.u8(n);
    this.u8(n >> 8);
  }
  u32(n: number) {
    for (let i = 0; i < 4; i++) this.u8(Math.floor(n / 2 ** (8 * i)));
  }
  u64(n: bigint) {
    let v = BigInt.asUintN(64, n);
    for (let i = 0; i < 8; i++) {
      this.u8(Number(v & 0xffn));
      v >>= 8n;
    }
  }
  bytes(b: Uint8Array) {
    for (const x of b) this.out.push(x);
  }
  key(a: Address) {
    this.bytes(new PublicKey(a).toBytes());
  }
  vec<T>(items: readonly T[], each: (t: T) => void) {
    this.u32(items.length);
    items.forEach(each);
  }
  done(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

function hex(s: string): Uint8Array {
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}

/** Anchor account discriminator: the first 8 bytes of sha256("account:<Name>"). */
function discriminator(name: string): Uint8Array {
  return hex(sha256Hex(new TextEncoder().encode(`account:${name}`)).slice(0, 16));
}

export interface MultisigAccount {
  createKey: Address;
  configAuthority: Address | null;
  threshold: number;
  timeLockSec: number;
  transactionIndex: bigint;
  staleTransactionIndex: bigint;
  rentCollector: Address | null;
  bump: number;
  members: { key: Address; mask: number }[];
}

const DEFAULT_KEY = "11111111111111111111111111111111";

export function writeMultisig(m: MultisigAccount): Uint8Array {
  const w = new Writer();
  w.bytes(discriminator("Multisig"));
  w.key(m.createKey);
  w.key(m.configAuthority ?? DEFAULT_KEY);
  w.u16(m.threshold);
  w.u32(m.timeLockSec);
  w.u64(m.transactionIndex);
  w.u64(m.staleTransactionIndex);
  if (m.rentCollector === null) w.u8(0);
  else {
    w.u8(1);
    w.key(m.rentCollector);
  }
  w.u8(m.bump);
  w.vec(m.members, (x) => {
    w.key(x.key);
    w.u8(x.mask);
  });
  return w.done();
}

export type ProposalState = "draft" | "active" | "rejected" | "approved" | "executed" | "cancelled";

const STATUS_TAG: Record<ProposalState, number> = { draft: 0, active: 1, rejected: 2, approved: 3, executed: 5, cancelled: 6 };

export interface ProposalAccount {
  multisig: Address;
  transactionIndex: bigint;
  status: ProposalState;
  /** Unix seconds of the last status change. */
  timestamp: bigint;
  bump: number;
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
}

export function writeProposal(p: ProposalAccount): Uint8Array {
  const w = new Writer();
  w.bytes(discriminator("Proposal"));
  w.key(p.multisig);
  w.u64(p.transactionIndex);
  w.u8(STATUS_TAG[p.status]);
  w.u64(p.timestamp);
  w.u8(p.bump);
  for (const list of [p.approved, p.rejected, p.cancelled]) w.vec(list, (k) => w.key(k));
  return w.done();
}

export interface VaultTransactionAccount {
  multisig: Address;
  creator: Address;
  index: bigint;
  bump: number;
  vaultIndex: number;
  vaultBump: number;
  ephemeralSignerBumps: number[];
  message: VaultMessage;
}

export function writeVaultTransaction(t: VaultTransactionAccount): Uint8Array {
  const w = new Writer();
  w.bytes(hex(ACCOUNT_DISCRIMINATORS.VaultTransaction));
  w.key(t.multisig);
  w.key(t.creator);
  w.u64(t.index);
  w.u8(t.bump);
  w.u8(t.vaultIndex);
  w.u8(t.vaultBump);
  w.vec(t.ephemeralSignerBumps, (b) => w.u8(b));
  const m = t.message;
  w.u8(m.numSigners);
  w.u8(m.numWritableSigners);
  w.u8(m.numWritableNonSigners);
  w.vec(m.accountKeys, (k) => w.key(k));
  w.vec(m.instructions, (ix) => {
    w.u8(ix.programIdIndex);
    w.vec(ix.accountIndexes, (i) => w.u8(i));
    w.vec([...ix.data], (b) => w.u8(b));
  });
  w.vec(m.addressTableLookups, (l) => {
    w.key(l.accountKey);
    w.vec(l.writableIndexes, (i) => w.u8(i));
    w.vec(l.readonlyIndexes, (i) => w.u8(i));
  });
  // The stored message must also be a valid compact message; this throws when it is not.
  encodeVaultMessage(m);
  return w.done();
}

/** The Clock sysvar: slot, epoch start, epoch, leader schedule epoch, unix timestamp (i64 at 32). */
export function writeClock(slot: bigint, unixSeconds: bigint): Uint8Array {
  const w = new Writer();
  w.u64(slot);
  w.u64(unixSeconds - 3600n);
  w.u64(slot / 432000n);
  w.u64(slot / 432000n + 1n);
  w.u64(unixSeconds);
  return w.done();
}
