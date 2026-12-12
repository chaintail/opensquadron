/**
 * The form of S04 as plain data, and everything the screen derives from it: the members that will be
 * created, the threshold, the time lock, the arguments of the builder, the draft the health checks run
 * on, and the hash of what the person was shown. Pure; tested under `node --test`.
 */
import type { Address, CreateSquadronArgs, Exact, Finding, SquadronSnapshot } from "@opensquadron/contracts";
import { checkApprovedUnexecuted, checkControlled, checkSpendingLimits, checkThreshold, checkTimeLock } from "@opensquadron/squads";
import { multisigPda, sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeBase58, isAddress } from "../../app/address.ts";
import { ADDED, WORDS } from "./words.ts";

/** Squads stores the time lock in 4 bytes; its program refuses more than three months. */
export const MAX_LOCK_SEC = 7_776_000;
/** One transaction holds the members: each costs 33 bytes of the 1,232 a packet allows. */
export const MAX_MEMBERS = 16;

export type LockChoice = "60" | "3600" | "86400" | "custom";
export type RentChoice = "vault0" | "none";

export interface MemberRow {
  /** Stable identity of the row, for React and for test ids. */
  id: number;
  key: string;
  propose: boolean;
  vote: boolean;
  execute: boolean;
}

export interface Perms {
  propose: boolean;
  vote: boolean;
  execute: boolean;
}

export interface Form {
  name: string;
  /** The connected key's permissions: all on until the person turns one off. */
  you: Perms;
  rows: MemberRow[];
  /** `null` until the person moves the stepper; then the threshold follows the members only as a limit. */
  threshold: number | null;
  lock: LockChoice;
  customSeconds: string;
  rent: RentChoice;
  nextId: number;
}

export function newRow(id: number): MemberRow {
  return { id, key: "", propose: true, vote: true, execute: true };
}

/** You plus one empty member row; a 1 h lock; Vault 0 collects the rent. */
export function defaultForm(): Form {
  return { name: "", you: { propose: true, vote: true, execute: true }, rows: [newRow(1)], threshold: null, lock: "3600", customSeconds: "", rent: "vault0", nextId: 2 };
}

// ---------- members ----------

export type RowRead = { kind: "empty" | "bad" | "duplicate" | "unusable" } | { kind: "ok"; key: Address };

// This flow adds human wallet signers. A program address or a small-order point cannot
// fill that role. Cache public keys only, since the live preview reads a row several times.
const signers = new Map<string, boolean>();
export function isWalletKey(text: string): boolean {
  if (!isAddress(text)) return false;
  const known = signers.get(text);
  if (known !== undefined) return known;
  let valid = false;
  try {
    const point = ed25519.Point.fromBytes(decodeBase58(text)!);
    valid = !point.isSmallOrder() && point.isTorsionFree();
  } catch { /* Off-curve address. */ }
  if (signers.size >= 64) signers.clear();
  signers.set(text, valid);
  return valid;
}

// Ignore surrounding ASCII whitespace only. Never join fragments of different addresses.
const clean = (text: string) => text.replace(/^[ \r\n\t]+|[ \r\n\t]+$/g, "");

/** What a row's text is: nothing yet, not an address, a key already in the list, or a member. */
export function readRow(form: Form, row: MemberRow, you: Address | null): RowRead {
  if (row.key.length > 96) return { kind: "bad" };
  const text = clean(row.key);
  if (text === "") return row.key === "" ? { kind: "empty" } : { kind: "bad" };
  if (!isAddress(text)) return { kind: "bad" };
  if (text === you) return { kind: "duplicate" };
  if (!isWalletKey(text)) return { kind: "unusable" };
  const first = form.rows.find((r) => r.key.length <= 96 && clean(r.key) === text);
  if (first && first.id !== row.id) return { kind: "duplicate" };
  return { kind: "ok", key: text };
}

export interface Member {
  key: Address;
  initiate: boolean;
  vote: boolean;
  execute: boolean;
  you: boolean;
}

/** The members the squadron will have: the connected key first, then every row that holds an address. */
export function membersOf(form: Form, you: Address | null): Member[] {
  const out: Member[] = [];
  if (you !== null) out.push({ key: you, initiate: form.you.propose, vote: form.you.vote, execute: form.you.execute, you: true });
  for (const row of form.rows) {
    const r = readRow(form, row, you);
    if (r.kind === "ok") out.push({ key: r.key, initiate: row.propose, vote: row.vote, execute: row.execute, you: false });
  }
  return out;
}

/** The first row that is not valid, if any: it blocks creating. */
export function rowsInvalid(form: Form, you: Address | null): boolean {
  if (form.rows.length >= MAX_MEMBERS) return true;
  return form.rows.some((r) => {
    const k = readRow(form, r, you).kind;
    return k === "empty" ? form.rows.length > 1 : k !== "ok";
  });
}

export type ImportResult = { ok: true; form: Form; count: number } | { ok: false; error: string };

/** Atomic import. Fill existing blanks before creating rows. Preserve manually assigned permissions. */
export function importMembers(form: Form, you: Address | null, input: string): ImportResult {
  if (input.length > 1024) return { ok: false, error: "This list is too long. Use up to 15 wallet addresses." };
  const keys = clean(input).split(/,|\r?\n/).map(clean);
  const rows = [...form.rows];
  let nextId = form.nextId;
  const seen = new Set([you, ...rows.map((row) => clean(row.key)).filter(Boolean)]);
  for (const [i, key] of keys.entries()) {
    if (!isWalletKey(key)) return { ok: false, error: `Check address ${i + 1}. Paste one wallet address per line.` };
    if (seen.has(key)) return { ok: false, error: `Address ${i + 1} is already on the list.` };
    const blank = rows.findIndex((row) => clean(row.key) === "");
    if (blank >= 0) rows[blank] = { ...rows[blank]!, key };
    else if (rows.length < MAX_MEMBERS - 1) rows.push({ ...newRow(nextId++), key });
    else return { ok: false, error: "A squadron can start with up to 16 members, including you." };
    seen.add(key);
  }
  return { ok: true, form: { ...form, rows, nextId }, count: keys.length };
}

export function voters(members: readonly Member[]): number {
  return members.filter((m) => m.vote).length;
}

/** A column of chips with nobody in it cannot make a squadron that works. */
export function everyRoleCovered(members: readonly Member[]): boolean {
  return members.some((m) => m.initiate) && members.some((m) => m.vote) && members.some((m) => m.execute);
}

export function canParticipate(m: Member): boolean {
  return m.initiate || m.vote || m.execute;
}

/** The default is a majority of the voters: 1 of 1, 2 of 2, 2 of 3, 3 of 4. */
export function majority(n: number): number {
  return Math.max(1, Math.floor(n / 2) + 1);
}

/** The threshold in force: the person's choice held inside 1 to the number of voters, else a majority. */
export function thresholdOf(form: Form, members: readonly Member[]): number {
  const n = Math.max(1, voters(members));
  if (form.threshold === null) return majority(n);
  return Math.min(Math.max(1, form.threshold), n);
}

// ---------- time lock and rent collector ----------

export type Lock = { ok: true; seconds: number } | { ok: false };

export function lockOf(form: Form): Lock {
  if (form.lock !== "custom") return ["60", "3600", "86400"].includes(form.lock)
    ? { ok: true, seconds: Number(form.lock) } : { ok: false };
  const text = form.customSeconds;
  if (!/^(?:0|[1-9][0-9]{0,6})$/.test(text)) return { ok: false };
  const seconds = Number(text);
  return seconds > MAX_LOCK_SEC ? { ok: false } : { ok: true, seconds };
}

/** "1 min", "1 h", "24 h", "90 s": the unit follows the figure, never split from it. */
export function lockText(seconds: number): string {
  const nb = " ";
  if (seconds > 0 && seconds % 86_400 === 0 && seconds >= 172_800) return `${seconds / 86_400}${nb}d`;
  if (seconds > 0 && seconds % 3_600 === 0) return `${seconds / 3_600}${nb}h`;
  if (seconds > 0 && seconds % 60 === 0) return `${seconds / 60}${nb}min`;
  return `${seconds}${nb}s`;
}

// ---------- what the builder gets, and the hash of what was shown ----------

export function createArgs(form: Form, creator: Address): CreateSquadronArgs | null {
  if (!isWalletKey(creator) || rowsInvalid(form, creator)) return null;
  const members = membersOf(form, creator);
  const lock = lockOf(form);
  if (!lock.ok || !everyRoleCovered(members) || !members.every(canParticipate)) return null;
  if (form.threshold !== null && (!Number.isInteger(form.threshold) || form.threshold !== thresholdOf(form, members))) return null;
  if (form.rent !== "vault0" && form.rent !== "none") return null;
  return {
    creator,
    members: members.map((m) => ({ key: m.key, initiate: m.initiate, vote: m.vote, execute: m.execute, kind: "human" as const })),
    threshold: thresholdOf(form, members),
    timeLockSec: lock.seconds,
    rentCollector: form.rent === "vault0" ? "vault0" : null,
  };
}

function bytesOf(address: Address): Uint8Array {
  const out = new Uint8Array(32);
  // A fixed-length base58 decode: addresses are checked by the caller.
  const digits: number[] = [];
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  for (const ch of address) {
    let carry = ALPHABET.indexOf(ch);
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) * 58;
      digits[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  digits.reverse();
  out.set(digits, 32 - digits.length);
  return out;
}

/**
 * The `multisig_create_v2` arguments without the memo, as Borsh writes them: no config authority, the
 * threshold, the members with their permission bits, the time lock, the rent collector. This is what a
 * `squadron.create` intent hashes; it is built from the arguments the screen showed, never from the
 * transaction the builder returned. `multisig` is needed only to derive Vault 0 for the collector.
 */
export function shownPayload(args: CreateSquadronArgs, multisig: Address): Uint8Array {
  const out: number[] = [0];
  const u16 = (v: number) => out.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (v: number) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  u16(args.threshold);
  u32(args.members.length);
  for (const m of args.members) {
    out.push(...bytesOf(m.key), (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0));
  }
  u32(args.timeLockSec ?? 0);
  if (args.rentCollector === null || args.rentCollector === undefined) out.push(0);
  else out.push(1, ...bytesOf(args.rentCollector === "vault0" ? vaultPda(multisig, 0) : args.rentCollector));
  return Uint8Array.from(out);
}

export function shownHash(args: CreateSquadronArgs, multisig: Address): string {
  return sha256Hex(shownPayload(args, multisig));
}

/** The multisig a create key makes. The key is the one the device drew; the PDA is derived here. */
export function multisigOf(createKey: Address): Address {
  return multisigPda(createKey);
}

// ---------- the health preview ----------

export type Mark = "pass" | "review" | "stop";
export type CheckId = "h1" | "h2" | "h3" | "h4" | "h5";
export interface HealthRow {
  id: CheckId;
  name: string;
  mark: Mark;
  evidence: string;
}

/** The squadron as the draft describes it, in the shape the S13 checks read. */
export function draftSnapshot(form: Form, you: Address | null): SquadronSnapshot {
  const members = membersOf(form, you);
  const lock = lockOf(form);
  const placeholder = you ?? "11111111111111111111111111111111";
  return {
    multisig: placeholder,
    createKey: placeholder,
    configAuthority: null,
    threshold: thresholdOf(form, members),
    // A custom lock that cannot be read counts as none until it can.
    timeLockSec: lock.ok ? lock.seconds : 0,
    transactionIndex: "0",
    staleTransactionIndex: "0",
    rentCollector: null,
    members: members.map((m) => ({ key: m.key, initiate: m.initiate, vote: m.vote, execute: m.execute, kind: "human" as const })),
    vaults: [],
    spendingLimits: [],
    slot: 0,
  };
}

const mark = (f: Finding): Mark => (f.verdict === "pass" ? "pass" : f.verdict === "stop" ? "stop" : "review");

/** The reason a threshold check gives, in S13's words where it has them. */
function thresholdEvidence(f: Finding, t: number, members: readonly Member[]): string {
  const n = voters(members);
  const executors = members.filter((m) => m.execute).length;
  if (f.verdict === "pass") return WORDS.evidence.h2(t, n);
  if (executors === 0) return ADDED.noExecutor;
  if (t === 1 && n > 1) return members.some((m) => m.vote && m.initiate && m.execute)
    ? WORDS.thresholdAlone(t, n) : "One vote is enough to approve a proposal.";
  if (t === 1 && n === 1) return ADDED.oneApprover;
  if (t < Math.ceil(n / 2)) return ADDED.lessThanMajority(t, n);
  return ADDED.oneExecutor;
}

/** H1 to H5 for the draft, from the same check code S13 runs on a squadron read from chain. */
export function healthOf(form: Form, you: Address | null, now: number): HealthRow[] {
  const snapshot = draftSnapshot(form, you);
  const options = { now, endpoint: "draft" };
  const members = membersOf(form, you);
  const t = snapshot.threshold;
  const h1 = checkTimeLock(snapshot, options);
  const h2 = checkThreshold(snapshot, options);
  const h3 = checkControlled(snapshot, options);
  const h4 = checkSpendingLimits(snapshot, options);
  const h5 = checkApprovedUnexecuted(snapshot, [], options);
  const issue = !everyRoleCovered(members) ? ADDED.needEach
    : members.some((m) => !canParticipate(m)) ? ADDED.needsRole
    : form.threshold !== null && form.threshold > voters(members) ? ADDED.needVoters
    : null;
  return [
    lockOf(form).ok
      ? { id: "h1", name: WORDS.checkNames.h1, mark: mark(h1), evidence: h1.verdict === "pass" ? WORDS.evidence.h1(lockText(snapshot.timeLockSec)) : WORDS.noWait }
      : { id: "h1", name: WORDS.checkNames.h1, mark: "stop", evidence: ADDED.badSeconds },
    issue
      ? { id: "h2", name: WORDS.checkNames.h2, mark: "stop", evidence: issue }
      : { id: "h2", name: WORDS.checkNames.h2, mark: mark(h2), evidence: thresholdEvidence(h2, t, members) },
    { id: "h3", name: WORDS.checkNames.h3, mark: mark(h3), evidence: WORDS.evidence.h3 },
    { id: "h4", name: WORDS.checkNames.h4, mark: mark(h4), evidence: WORDS.evidence.h4 },
    { id: "h5", name: WORDS.checkNames.h5, mark: mark(h5), evidence: WORDS.evidence.h5 },
  ];
}

export interface Summary {
  tone: Mark;
  text: string;
}

export function summaryOf(rows: readonly HealthRow[]): Summary {
  const stops = rows.filter((r) => r.mark === "stop").length;
  const looks = rows.filter((r) => r.mark === "review").length;
  if (stops > 0) return { tone: "stop", text: WORDS.summaryStop(stops) };
  if (looks > 0) return { tone: "review", text: WORDS.summaryLook(looks) };
  return { tone: "pass", text: WORDS.summaryPass(rows.length) };
}

// ---------- the creation fee ----------

/** The fee as an exact decimal of SOL. */
export function feeText(sol: Exact): string {
  return `${sol} SOL`;
}
