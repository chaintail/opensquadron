/**
 * Canonical decode and byte-exact re-encode of a Solana wire transaction (legacy or v0).
 * Written from the Solana message format; it trusts no library's leniency: trailing bytes,
 * long-form lengths, duplicate keys and out-of-range indexes are all refused.
 */
import type { Address } from "@opensquadron/contracts";
import { Reader, addressBytes, encodeCompactU16, equalBytes } from "./bytes.ts";
import { refuse } from "./refusal.ts";

export const PACKET_DATA_SIZE = 1232;

export interface MessageHeader {
  numRequiredSignatures: number;
  numReadonlySignedAccounts: number;
  numReadonlyUnsignedAccounts: number;
}

export interface CompiledInstruction {
  programIdIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
}

export interface LookupRef {
  accountKey: Address;
  writableIndexes: number[];
  readonlyIndexes: number[];
}

export interface ParsedMessage {
  version: "legacy" | 0;
  header: MessageHeader;
  staticKeys: Address[];
  recentBlockhash: Address;
  instructions: CompiledInstruction[];
  lookups: LookupRef[];
}

export interface ParsedTransaction {
  signatures: Uint8Array[];
  message: ParsedMessage;
  /** The exact message bytes a signer signs. */
  messageBytes: Uint8Array;
  /** The full wire bytes. */
  bytes: Uint8Array;
}

export function loadedCount(m: ParsedMessage): number {
  let n = 0;
  for (const l of m.lookups) n += l.writableIndexes.length + l.readonlyIndexes.length;
  return n;
}

export function accountCount(m: ParsedMessage): number {
  return m.staticKeys.length + loadedCount(m);
}

/** The key at a message account index, or null when it is loaded from a lookup table. */
export function staticKeyAt(m: ParsedMessage, index: number): Address | null {
  return index < m.staticKeys.length ? (m.staticKeys[index] as Address) : null;
}

export function isSignerIndex(m: ParsedMessage, index: number): boolean {
  return index < m.header.numRequiredSignatures;
}

export function isWritableIndex(m: ParsedMessage, index: number): boolean {
  const h = m.header;
  const nStatic = m.staticKeys.length;
  if (index < h.numRequiredSignatures) return index < h.numRequiredSignatures - h.numReadonlySignedAccounts;
  if (index < nStatic) return index < nStatic - h.numReadonlyUnsignedAccounts;
  // loaded: all writable entries of all tables come first, then all readonly entries
  let w = 0;
  for (const l of m.lookups) w += l.writableIndexes.length;
  return index - nStatic < w;
}

/** Account indexes no instruction uses, as program or account; the fee payer (index 0) is exempt. */
export function unusedAccountIndexes(m: ParsedMessage): number[] {
  const used = new Set<number>([0]);
  for (const ix of m.instructions) {
    used.add(ix.programIdIndex);
    for (const a of ix.accountIndexes) used.add(a);
  }
  const out: number[] = [];
  for (let i = 0; i < accountCount(m); i++) if (!used.has(i)) out.push(i);
  return out;
}

export function signerKeys(m: ParsedMessage): Address[] {
  return m.staticKeys.slice(0, m.header.numRequiredSignatures);
}

function readMessage(r: Reader): ParsedMessage {
  const first = r.bytes[r.pos];
  if (first === undefined) return r.fail("the message is empty");
  let version: "legacy" | 0 = "legacy";
  if (first & 0x80) {
    const v = first & 0x7f;
    if (v !== 0) refuse("unsupportedVersion", `message version ${v}`);
    r.pos += 1;
    version = 0;
  }
  const header: MessageHeader = {
    numRequiredSignatures: r.u8("header"),
    numReadonlySignedAccounts: r.u8("header"),
    numReadonlyUnsignedAccounts: r.u8("header"),
  };
  const nKeys = r.compactU16("account key count");
  const staticKeys: Address[] = [];
  for (let i = 0; i < nKeys; i++) staticKeys.push(r.pubkey(`account key ${i}`));
  const recentBlockhash = r.pubkey("recent blockhash");
  const nIx = r.compactU16("instruction count");
  const instructions: CompiledInstruction[] = [];
  for (let i = 0; i < nIx; i++) {
    const programIdIndex = r.u8(`instruction ${i} program index`);
    const nAcc = r.compactU16(`instruction ${i} account count`);
    const accountIndexes = Array.from(r.take(nAcc, `instruction ${i} accounts`));
    const nData = r.compactU16(`instruction ${i} data length`);
    const data = r.take(nData, `instruction ${i} data`).slice();
    instructions.push({ programIdIndex, accountIndexes, data });
  }
  const lookups: LookupRef[] = [];
  if (version === 0) {
    const nLookups = r.compactU16("lookup table count");
    for (let i = 0; i < nLookups; i++) {
      const accountKey = r.pubkey(`lookup table ${i}`);
      const nW = r.compactU16(`lookup table ${i} writable count`);
      const writableIndexes = Array.from(r.take(nW, `lookup table ${i} writable indexes`));
      const nR = r.compactU16(`lookup table ${i} readonly count`);
      const readonlyIndexes = Array.from(r.take(nR, `lookup table ${i} readonly indexes`));
      lookups.push({ accountKey, writableIndexes, readonlyIndexes });
    }
  }
  return { version, header, staticKeys, recentBlockhash, instructions, lookups };
}

/** Structural rules the runtime's sanitizer applies, checked here so a refusal names the cause. */
function sanitize(m: ParsedMessage): void {
  const h = m.header;
  const nStatic = m.staticKeys.length;
  if (h.numRequiredSignatures === 0) refuse("malformed", "the message requires no signature");
  if (h.numReadonlySignedAccounts >= h.numRequiredSignatures) refuse("malformed", "the fee payer is not writable");
  if (h.numRequiredSignatures + h.numReadonlyUnsignedAccounts > nStatic) refuse("malformed", "the header counts more keys than the message holds");
  if (new Set<Address>(m.staticKeys).size !== nStatic) refuse("malformed", "an account key appears twice");
  const tables = new Set<Address>();
  for (const l of m.lookups) {
    // A table address may also be a static key (Squads execute passes its tables as accounts).
    if (tables.has(l.accountKey)) refuse("malformed", "a lookup table is named twice");
    tables.add(l.accountKey);
    if (l.writableIndexes.length + l.readonlyIndexes.length === 0) refuse("malformed", "a lookup table loads no account");
    // The runtime loads both entries and fails the transaction with AccountLoadedTwice.
    const entries = [...l.writableIndexes, ...l.readonlyIndexes];
    if (new Set(entries).size !== entries.length) refuse("malformed", `lookup table ${l.accountKey} loads one entry twice`);
  }
  const total = accountCount(m);
  if (total > 256) refuse("malformed", "the message references more than 256 accounts");
  m.instructions.forEach((ix, i) => {
    if (ix.programIdIndex === 0 || ix.programIdIndex >= nStatic) {
      refuse("malformed", `program index ${ix.programIdIndex} is the fee payer or not a static key`, i);
    }
    for (const a of ix.accountIndexes) if (a >= total) refuse("malformed", `account index ${a} is out of range`, i);
  });
}

export function encodeMessage(m: ParsedMessage): Uint8Array {
  const out: number[] = [];
  const push = (b: Uint8Array | number[]) => {
    for (const x of b) out.push(x);
  };
  if (m.version === 0) out.push(0x80);
  out.push(m.header.numRequiredSignatures, m.header.numReadonlySignedAccounts, m.header.numReadonlyUnsignedAccounts);
  encodeCompactU16(m.staticKeys.length, out);
  for (const k of m.staticKeys) push(addressBytes(k));
  push(addressBytes(m.recentBlockhash));
  encodeCompactU16(m.instructions.length, out);
  for (const ix of m.instructions) {
    out.push(ix.programIdIndex);
    encodeCompactU16(ix.accountIndexes.length, out);
    push(ix.accountIndexes);
    encodeCompactU16(ix.data.length, out);
    push(ix.data);
  }
  if (m.version === 0) {
    encodeCompactU16(m.lookups.length, out);
    for (const l of m.lookups) {
      push(addressBytes(l.accountKey));
      encodeCompactU16(l.writableIndexes.length, out);
      push(l.writableIndexes);
      encodeCompactU16(l.readonlyIndexes.length, out);
      push(l.readonlyIndexes);
    }
  }
  return Uint8Array.from(out);
}

export function encodeTransaction(signatures: Uint8Array[], message: ParsedMessage): Uint8Array {
  const out: number[] = [];
  encodeCompactU16(signatures.length, out);
  for (const s of signatures) for (const b of s) out.push(b);
  const msg = encodeMessage(message);
  const all = new Uint8Array(out.length + msg.length);
  all.set(out, 0);
  all.set(msg, out.length);
  return all;
}

/**
 * Decodes wire bytes and proves the decode is canonical: nothing follows the message and the
 * re-encoded transaction equals the input byte for byte.
 */
export function parseTransaction(bytes: Uint8Array): ParsedTransaction {
  const r = new Reader(bytes, "malformed");
  const nSig = r.compactU16("signature count");
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < nSig; i++) signatures.push(r.take(64, `signature ${i}`).slice());
  const messageStart = r.pos;
  const message = readMessage(r);
  const messageEnd = r.pos;
  r.end("the message", "trailingBytes");
  sanitize(message);
  if (nSig !== message.header.numRequiredSignatures) {
    refuse("malformed", `${nSig} signature slots for ${message.header.numRequiredSignatures} required signers`);
  }
  if (!equalBytes(encodeTransaction(signatures, message), bytes)) refuse("notCanonical", "re-encoding gives different bytes");
  return { signatures, message, messageBytes: bytes.slice(messageStart, messageEnd), bytes };
}

export function isEmptySignature(sig: Uint8Array): boolean {
  for (const b of sig) if (b !== 0) return false;
  return true;
}
