/**
 * `verifyPrepared`: the rule of PLAN section 3.3 applied to any `PreparedTx` before a wallet or a
 * server-held key signs it, bound to what the person was shown.
 *
 * 0. The intent (required): the action the person chose, the multisig, the vault index, the transaction
 *    index and the hash of the payload they saw. Nothing in it comes from the `PreparedTx`.
 * 1. Canonical decode and byte-exact re-encode; nothing after the message; at most 1,232 bytes.
 * 2. The fee payer and every required signer are the connected key (plus the create key, only when
 *    creating a squadron), and no slot but the create key's arrives signed.
 * 3. Every instruction is on the allow-list: ComputeBudget, exactly the Squads instructions of the
 *    action in order, and, before a vault execute only, instructions of the verifier's own prelude
 *    programs that never name a signer. Every account is used by an instruction.
 * 4. Every Squads account is re-derived here from the intent, every account the program writes is
 *    writable, and the payload the transaction carries (or the account it acts on, read by the device)
 *    hashes to the intent's payload hash. A vault message, inline or buffered, is decoded in full and
 *    may only need the vault's and its ephemeral signers' signatures.
 * 5. What the transaction declares about itself (purpose, multisig, index, fee payer, signers, Squads
 *    instruction list, prelude programs, compute limit, heap) matches its bytes and the intent.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, PreparedTxPurpose, SignAction, SignIntent, U64, VerifyOptions } from "@opensquadron/contracts";
import { PREPARED_TX_PURPOSES, SIGN_ACTIONS, SIGN_ACTION_PURPOSES } from "@opensquadron/contracts";
import { decodeTransactionAccount, decodeTransactionBuffer } from "./accounts.ts";
import type { TransactionAccount } from "./accounts.ts";
import { decodeBatchStopAccount, isBatchAccount, type BatchStopAccount } from "./batch.ts";
import { equalBytes, fromBase64, hex, tryAddressBytes } from "./bytes.ts";
import { refusal, refuse, isTxRefusedError } from "./refusal.ts";
import type { TxRefusal } from "./refusal.ts";
import { sha256Hex } from "./sha256.ts";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  HAS_REMAINING_ACCOUNTS,
  MAX_BUFFER_SIZE,
  PRELUDE_PROGRAMS,
  SQUADS_ACCOUNTS,
  SQUADS_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  WRITABLE_ACCOUNTS,
  decodeSquadsArgs,
  decodeVaultMessage,
  ephemeralSignerPda,
  findTransactionBufferIndex,
  multisigPda,
  programConfigPda,
  proposalPda,
  squadsInstructionName,
  transactionBufferPda,
  transactionPda,
  vaultPda,
} from "./squads.ts";
import type { SquadsArgs, SquadsInstructionName, VaultMessage } from "./squads.ts";
import { PACKET_DATA_SIZE, isEmptySignature, isSignerIndex, isWritableIndex, parseTransaction, signerKeys, staticKeyAt, unusedAccountIndexes } from "./wire.ts";
import type { ParsedMessage, ParsedTransaction } from "./wire.ts";

export type { SignAction, SignIntent, VerifyOptions };

/** Default ceiling on the priority fee one transaction may charge its fee payer: 0.005 SOL. */
export const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 5_000_000n;

export interface CheckedSquadsInstruction {
  /** Position in the outer message. */
  index: number;
  name: SquadsInstructionName;
  accounts: Record<string, Address>;
  /** Static keys passed after the fixed accounts (execute only). */
  remaining: (Address | null)[];
  decoded: SquadsArgs;
  /**
   * The complete proposed vault message, decoded: for `vault_transaction_create` from its argument, for
   * a create from a buffer from the buffer account, for a buffer step from the complete message.
   */
  innerMessage?: VaultMessage;
}

export interface CheckedTx {
  action: SignAction;
  purpose: PreparedTxPurpose;
  bytes: Uint8Array;
  size: number;
  version: "legacy" | 0;
  feePayer: Address;
  signers: Address[];
  message: ParsedMessage;
  squads: CheckedSquadsInstruction[];
  prelude: { index: number; programId: Address }[];
  computeBudget: {
    unitLimit?: number;
    unitPriceMicroLamports?: U64;
    heapBytes?: number;
    loadedAccountsDataSizeLimit?: number;
    /** Worst-case priority fee in lamports, rounded up. */
    priorityFeeLamports: U64;
  };
}

export type TxCheckResult = { ok: true; tx: CheckedTx } | { ok: false; refusal: TxRefusal };

// ---- the actions ----

const VAULT_CREATE: SquadsInstructionName[] = ["vault_transaction_create", "vault_transaction_create_from_buffer"];

/** Actions that act on an existing transaction and need its account as evidence. */
const ON_TRANSACTION: readonly SignAction[] = ["approve", "reject", "cancel", "approveAndExecute", "execute", "close"];
type ReviewedAccount = TransactionAccount | BatchStopAccount;

/** The Squads instructions of an action, one per slot, in order. */
function actionSlots(action: SignAction, account: ReviewedAccount | null): SquadsInstructionName[][] {
  const execute: SquadsInstructionName = account?.kind === "config" ? "config_transaction_execute" : "vault_transaction_execute";
  const close: SquadsInstructionName = account?.kind === "config" ? "config_transaction_accounts_close" : "vault_transaction_accounts_close";
  switch (action) {
    case "squadron.create":
      return [["multisig_create_v2"]];
    case "vault.create":
      return [VAULT_CREATE, ["proposal_create"]];
    case "vault.createAndApprove":
      return [VAULT_CREATE, ["proposal_create"], ["proposal_approve"]];
    case "config.create":
      return [["config_transaction_create"], ["proposal_create"]];
    case "config.createAndApprove":
      return [["config_transaction_create"], ["proposal_create"], ["proposal_approve"]];
    case "buffer.write":
      return [["transaction_buffer_create", "transaction_buffer_extend"]];
    case "approve":
      return [["proposal_approve"]];
    case "reject":
      return [["proposal_reject"]];
    case "cancel":
      return [["proposal_cancel_v2"]];
    case "approveAndExecute":
      return [["proposal_approve"], [execute]];
    case "execute":
      return [[execute]];
    case "close":
      return [[close]];
    case "buffer.close":
      return [["transaction_buffer_close"]];
  }
}

/** The Squads instruction names a purpose may contain, over every action of that purpose. */
export function allowedSquadsInstructions(purpose: PreparedTxPurpose): SquadsInstructionName[] {
  const out = new Set<SquadsInstructionName>();
  for (const action of SIGN_ACTIONS) {
    if (SIGN_ACTION_PURPOSES[action] !== purpose) continue;
    for (const kind of ["vault", "config"] as const) {
      const probe = { kind } as TransactionAccount;
      for (const slot of actionSlots(action, probe)) for (const n of slot) out.add(n);
    }
  }
  return [...out];
}

function checkSequence(action: SignAction, slots: SquadsInstructionName[][], found: { name: SquadsInstructionName; index: number }[]): void {
  const allowed = new Set(slots.flat());
  for (const f of found) if (!allowed.has(f.name)) refuse("squadsInstructionNotAllowed", `${f.name} is not part of ${action}`, f.index);
  if (found.length !== slots.length) {
    refuse("squadsInstructionOrder", `${action} is ${slots.map((s) => s.join("|")).join(", ")}; found ${found.map((f) => f.name).join(", ") || "none"}`);
  }
  found.forEach((f, i) => {
    if (!(slots[i] as SquadsInstructionName[]).includes(f.name)) refuse("squadsInstructionOrder", `${f.name} in place of ${(slots[i] as string[]).join("|")}`, f.index);
  });
}

// ---- helpers ----

const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;
const HASH_HEX = /^[0-9a-f]{64}$/;

/** A canonical u64 of at least 1 (Squads transaction indexes start at 1), or null. */
function transactionIndexOf(text: unknown): bigint | null {
  if (typeof text !== "string" || !U64_TEXT.test(text)) return null;
  const v = BigInt(text);
  return v >= 1n && v <= U64_MAX ? v : null;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return s.size === a.length && b.every((x) => s.has(x));
}

function isStringArray(x: unknown): x is string[] {
  return Array.isArray(x) && x.every((v) => typeof v === "string");
}

interface Want {
  action: SignAction;
  multisig: Address;
  vaultIndex: number | null;
  index: bigint | null;
  hash: string;
}

/** Checks the intent's own shape for its action. A malformed intent is refused, never guessed at. */
function readIntent(intent: SignIntent): Want {
  const bad = (what: string): never => refuse("declarationMismatch", `the intent ${what}`);
  if (typeof intent !== "object" || intent === null) bad("is missing");
  const action = intent.action;
  if (!(SIGN_ACTIONS as readonly string[]).includes(action)) bad(`names an unknown action ${String(action)}`);
  if (typeof intent.multisig !== "string" || tryAddressBytes(intent.multisig) === null) bad("multisig is not an address");
  if (typeof intent.payloadHash !== "string" || !HASH_HEX.test(intent.payloadHash)) bad("payload hash is not 64 lowercase hex digits");
  const v = intent.vaultIndex;
  const vaultOk = v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255);
  if (!vaultOk) bad("vault index is not null or 0 to 255");
  const vaultRule =
    action === "squadron.create" || action === "config.create" || action === "config.createAndApprove"
      ? "null"
      : action === "vault.create" || action === "vault.createAndApprove" || action === "buffer.write" || action === "buffer.close"
        ? "number"
        : "either";
  if (vaultRule === "null" && v !== null) bad(`for ${action} has a vault index`);
  if (vaultRule === "number" && v === null) bad(`for ${action} has no vault index`);
  let index: bigint | null = null;
  if (action === "squadron.create" || action === "buffer.close") {
    if (intent.transactionIndex !== null) bad(`for ${action} has a transaction index`);
  } else {
    index = transactionIndexOf(intent.transactionIndex);
    if (index === null) bad("transaction index is not a u64 of at least 1");
  }
  return { action, multisig: intent.multisig, vaultIndex: v, index, hash: intent.payloadHash };
}

/** The transaction account the person was shown, bound to the intent. */
function readTransactionAccount(data: Uint8Array | undefined, want: Want): ReviewedAccount | null {
  const batch = data instanceof Uint8Array && isBatchAccount(data);
  if (batch && want.action !== "reject" && want.action !== "cancel") {
    refuse("squadsInstructionNotAllowed", "a Batch permits only rejection or cancellation");
  }
  if (!ON_TRANSACTION.includes(want.action)) return null;
  if (!(data instanceof Uint8Array)) return refuse("declarationMismatch", `${want.action} needs the transaction account that was shown`);
  const a = batch ? decodeBatchStopAccount(data) : decodeTransactionAccount(data);
  if (a.multisig !== want.multisig) refuse("wrongMultisig", `the transaction account belongs to ${a.multisig}`);
  if (a.index !== want.index) refuse("wrongTransactionIndex", `the transaction account is index ${a.index}, shown ${String(want.index)}`);
  if (a.kind !== "config" && a.vaultIndex !== want.vaultIndex) refuse("wrongPda", `the transaction runs as vault ${a.vaultIndex}, shown ${String(want.vaultIndex)}`);
  if (a.kind === "config" && want.vaultIndex !== null) refuse("wrongPda", "a config transaction was shown as a vault transaction");
  payloadIs(a.payload, want, "the transaction account");
  if (a.kind === "batch") {
    if (a.size === 0 || a.executed >= a.size) refuse("declarationMismatch", "the Batch has no remaining items");
    if (want.action === "reject" && a.executed !== 0) refuse("declarationMismatch", "a Batch already executing cannot be rejected");
  }
  return a;
}

function payloadIs(payload: Uint8Array, want: Want, what: string, instruction?: number): void {
  const got = sha256Hex(payload);
  if (got !== want.hash) refuse("declarationMismatch", `${what} hashes to ${got}, the payload shown hashes to ${want.hash}`, instruction);
}

function decodePrepared(prepared: PreparedTx): ParsedTransaction {
  if (typeof prepared?.txB64 !== "string") refuse("malformed", "txB64 is missing");
  const bytes = fromBase64(prepared.txB64);
  if (bytes === null) refuse("malformed", "txB64 is not canonical base64");
  if (bytes.length > PACKET_DATA_SIZE) refuse("tooLarge", `${bytes.length} bytes`);
  const parsed = parseTransaction(bytes);
  // Second, independent decoder: the library wallets use must read the same bytes the same way.
  let again: Uint8Array;
  try {
    again = VersionedTransaction.deserialize(bytes).serialize();
  } catch (e) {
    return refuse("notCanonical", `the reference decoder refuses the bytes: ${(e as Error).message}`);
  }
  if (!equalBytes(again, bytes)) refuse("notCanonical", "the reference decoder re-encodes different bytes");
  return parsed;
}

/** Decodes and canonically checks the bytes of a prepared transaction, without the rest of the rule. */
export function decodePreparedTx(prepared: PreparedTx): { ok: true; tx: ParsedTransaction } | { ok: false; refusal: TxRefusal } {
  try {
    return { ok: true, tx: decodePrepared(prepared) };
  } catch (e) {
    return { ok: false, refusal: toRefusal(e) };
  }
}

export function toRefusal(e: unknown): TxRefusal {
  if (isTxRefusedError(e)) return e.refusal;
  // Fail closed: an error this module did not foresee is a refusal, never a pass.
  return refusal("malformed", e instanceof Error ? e.message : String(e));
}

const MAX_COMPUTE_UNITS = 1_400_000;
const MIN_HEAP = 32 * 1024;
const MAX_HEAP = 256 * 1024;

function validHeap(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_HEAP && n <= MAX_HEAP && n % 1024 === 0;
}

// ---- the rule ----

function check(prepared: PreparedTx, connectedKey: Address, intent: SignIntent, options: VerifyOptions): CheckedTx {
  const K = connectedKey;
  if (typeof K !== "string" || tryAddressBytes(K) === null) refuse("wrongFeePayer", "the connected key is not an address");

  // 0. the intent, and the declarations against it
  const want = readIntent(intent);
  const { action } = want;
  const M = want.multisig;
  const purpose = prepared.purpose;
  if (!(PREPARED_TX_PURPOSES as readonly string[]).includes(purpose)) refuse("declarationMismatch", `unknown purpose ${String(purpose)}`);
  if (purpose !== SIGN_ACTION_PURPOSES[action]) refuse("declarationMismatch", `purpose ${purpose}; ${action} is ${SIGN_ACTION_PURPOSES[action]}`);
  if (prepared.multisig !== M) refuse("wrongMultisig", `declared ${String(prepared.multisig)}, shown ${M}`);
  if (prepared.transactionIndex !== undefined && transactionIndexOf(prepared.transactionIndex) === null) {
    refuse("declarationMismatch", `transactionIndex ${String(prepared.transactionIndex)} is not a u64 of at least 1`);
  }
  if (want.index === null ? prepared.transactionIndex !== undefined : prepared.transactionIndex !== intent.transactionIndex) {
    refuse("wrongTransactionIndex", `declared ${String(prepared.transactionIndex)}, shown ${String(intent.transactionIndex)}`);
  }
  const account = readTransactionAccount(options.transactionAccount, want);

  // 1. bytes
  const parsed = decodePrepared(prepared);
  const m = parsed.message;

  // 2. fee payer and signers
  const feePayer = m.staticKeys[0] as Address;
  if (feePayer !== K) refuse("wrongFeePayer", `the message is paid by ${feePayer}`);
  if (prepared.feePayer !== K) refuse("wrongFeePayer", `declared fee payer ${prepared.feePayer}`);
  const signers = signerKeys(m);
  const maxSigners = action === "squadron.create" ? 2 : 1;
  if (signers.length > maxSigners) refuse("unexpectedSigner", `signers ${signers.join(", ")}`);
  if (!isStringArray(prepared.requiredSigners) || !sameSet(prepared.requiredSigners, signers)) {
    refuse("declarationMismatch", `declared signers ${String(prepared.requiredSigners)}, message signers ${signers.join(", ")}`);
  }
  if (!isEmptySignature(parsed.signatures[0] as Uint8Array)) refuse("unexpectedSignature", "the connected key's slot is already signed");

  // 3. instruction allow-list
  const found: { name: SquadsInstructionName; index: number }[] = [];
  const prelude: { index: number; programId: Address }[] = [];
  const budget: number[] = [];
  m.instructions.forEach((ix, i) => {
    const programId = m.staticKeys[ix.programIdIndex] as Address;
    if (programId === COMPUTE_BUDGET_PROGRAM_ID) {
      budget.push(i);
    } else if (programId === SQUADS_PROGRAM_ID) {
      const name = squadsInstructionName(ix.data);
      if (name === null) refuse("unknownSquadsInstruction", `discriminator of ${ix.data.length} bytes`, i);
      found.push({ name, index: i });
    } else if (PRELUDE_PROGRAMS.includes(programId)) {
      prelude.push({ index: i, programId });
    } else {
      refuse("instructionNotAllowed", `program ${programId}`, i);
    }
  });
  checkSequence(action, actionSlots(action, account), found);
  if (account?.kind === "batch" && budget.length) {
    // SQ-02 emits only the limit and price, in that order, before the one vote. Step 5
    // below still checks exact lengths, declared units, arithmetic and the fee ceiling.
    if (budget.length !== 2 || budget.some((position, i) => {
      const ix = m.instructions[position]!;
      return position !== i || ix.data[0] !== i + 2 || isWritableIndex(m, ix.programIdIndex);
    })) refuse("computeBudgetMismatch", "unexpected compute instructions for a Batch vote");
  }
  const names = found.map((f) => f.name);
  const declared = prepared.squadsInstructions;
  if (!isStringArray(declared) || declared.length !== names.length || declared.some((n, i) => n !== names[i])) {
    refuse("declarationMismatch", `declared ${JSON.stringify(declared)}, found ${JSON.stringify(names)}`);
  }
  const declaredPrelude = prepared.preludePrograms;
  const presentPrelude = [...new Set(prelude.map((p) => p.programId))];
  if (!isStringArray(declaredPrelude) || !sameSet(declaredPrelude, presentPrelude)) {
    refuse("declarationMismatch", `declared prelude programs ${JSON.stringify(declaredPrelude)}, found ${JSON.stringify(presentPrelude)}`);
  }
  const vaultExecute = found.find((f) => f.name === "vault_transaction_execute");
  for (const p of prelude) {
    if (vaultExecute === undefined) refuse("preludeNotAllowed", `${p.programId} without a vault execute`, p.index);
    if (p.index > vaultExecute.index) refuse("preludeNotAllowed", `${p.programId} after the vault execute`, p.index);
    const ix = m.instructions[p.index]!;
    for (const a of ix.accountIndexes) if (isSignerIndex(m, a)) refuse("preludeTouchesSigner", `${m.staticKeys[a]}`, p.index);
  }
  if (m.lookups.length > 0 && vaultExecute === undefined) {
    refuse("lookupTableNotAllowed", `${m.lookups.length} lookup tables in a ${action} transaction`);
  }
  const unused = unusedAccountIndexes(m);
  if (unused.length > 0) refuse("wrongAccount", `account ${staticKeyAt(m, unused[0] as number) ?? `loaded #${unused[0]}`} is used by no instruction`);

  // 4. Squads accounts, arguments and the payload
  const N = want.index;
  const idx = (): bigint => N as bigint; // every action that reaches an indexed instruction has an index
  let createKey: Address | null = null;
  const squads: CheckedSquadsInstruction[] = [];
  for (const f of found) {
    const ix = m.instructions[f.index]!;
    const i = f.index;
    const layout = SQUADS_ACCOUNTS[f.name];
    if (layout === undefined) return refuse("squadsInstructionNotAllowed", f.name, i);
    const n = ix.accountIndexes.length;
    let fixed = layout.length;
    if (f.name === "config_transaction_execute") {
      // rent payer and system program are optional and may be left off the end (allow-missing-optionals)
      if (n < 4) refuse("wrongAccount", `config_transaction_execute takes at least 4 accounts, found ${n}`, i);
      fixed = Math.min(n, layout.length);
    } else if (HAS_REMAINING_ACCOUNTS.includes(f.name) ? n < fixed : n !== fixed) {
      refuse("wrongAccount", `${f.name} takes ${fixed} accounts, found ${n}`, i);
    }
    const acc: Record<string, Address> = {};
    const at: Record<string, number> = {};
    layout.slice(0, fixed).forEach((name, j) => {
      const a = ix.accountIndexes[j] as number;
      const key = staticKeyAt(m, a);
      if (key === null) refuse("lookupTableNotAllowed", `${f.name} ${name} is loaded from a lookup table`, i);
      acc[name] = key;
      at[name] = a;
    });
    const remainingIdx = ix.accountIndexes.slice(fixed);
    for (const a of remainingIdx) if (isSignerIndex(m, a)) refuse("signerInRemainingAccounts", `${m.staticKeys[a]}`, i);
    for (const name of WRITABLE_ACCOUNTS[f.name] ?? []) {
      if (at[name] !== undefined && !isWritableIndex(m, at[name] as number)) refuse("wrongAccount", `${f.name} ${name} must be writable`, i);
    }
    const decoded = decodeSquadsArgs(f.name, ix.data, i);
    const entry: CheckedSquadsInstruction = { index: i, name: f.name, accounts: acc, remaining: remainingIdx.map((a) => staticKeyAt(m, a)), decoded };

    const is = (name: string, expected: Address, code: "wrongMultisig" | "wrongPda" | "wrongMember" | "wrongAccount") => {
      if (acc[name] !== expected) refuse(code, `${f.name} ${name} is ${acc[name]}, derived ${expected}`, i);
    };
    const member = (name: string) => is(name, K, "wrongMember");
    const system = () => is("systemProgram", SYSTEM_PROGRAM_ID, "wrongAccount");
    const vaultIs = (v: number) => {
      if (v !== want.vaultIndex) refuse("wrongPda", `${f.name} acts for vault ${v}, shown ${String(want.vaultIndex)}`, i);
    };
    const innerSigners = (inner: VaultMessage, allowed: (s: Address) => boolean) => {
      for (const s of inner.accountKeys.slice(0, inner.numSigners)) {
        if (!allowed(s)) refuse("innerSignerNotVault", `${s} would have to sign the execute`, i);
      }
    };

    is("multisig", M, "wrongMultisig");
    switch (decoded.name) {
      case "multisig_create_v2": {
        is("programConfig", programConfigPda(), "wrongPda");
        createKey = acc["createKey"] as Address;
        is("multisig", multisigPda(createKey), "wrongPda");
        member("creator");
        system();
        if (!isSignerIndex(m, ix.accountIndexes[3] as number)) refuse("wrongAccount", "the create key does not sign", i);
        // None and Some(Pubkey::default()) both make an autonomous multisig (multisig_create.rs:88)
        const authority = decoded.args.configAuthority;
        if (authority !== null && authority !== SYSTEM_PROGRAM_ID) refuse("controlledMultisig", `config authority ${authority}`, i);
        payloadIs(decoded.args.payload, want, "the squadron's arguments", i);
        break;
      }
      case "vault_transaction_create":
      case "vault_transaction_create_from_buffer": {
        const tx = transactionPda(M, idx());
        is("transaction", tx, "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        vaultIs(decoded.args.vaultIndex);
        let message: Uint8Array;
        if (decoded.name === "vault_transaction_create") {
          message = decoded.args.transactionMessage;
        } else {
          const msg = decoded.args.transactionMessage;
          if (msg.length !== 6 || msg.some((b) => b !== 0)) refuse("instructionDataMalformed", "a message from a buffer must be six zero bytes", i);
          member("bufferCreator");
          if (!(options.transactionBuffer instanceof Uint8Array)) refuse("innerMessageMalformed", "a create from a buffer needs the buffer account the device read", i);
          const buf = decodeTransactionBuffer(options.transactionBuffer);
          if (buf.multisig !== M) refuse("wrongMultisig", `the buffer belongs to ${buf.multisig}`, i);
          if (buf.creator !== K) refuse("wrongPda", `the buffer was created by ${buf.creator}`, i);
          is("transactionBuffer", transactionBufferPda(M, K, buf.bufferIndex), "wrongPda");
          vaultIs(buf.vaultIndex);
          if (buf.buffer.length !== buf.finalBufferSize) refuse("innerMessageMalformed", `the buffer holds ${buf.buffer.length} of ${buf.finalBufferSize} bytes`, i);
          if (hex(buf.finalBufferHash) !== want.hash) refuse("declarationMismatch", `the buffer is locked to ${hex(buf.finalBufferHash)}, the payload shown hashes to ${want.hash}`, i);
          message = buf.buffer;
        }
        payloadIs(message, want, "the vault message", i);
        const inner = decodeVaultMessage(message, i);
        const allowed = new Set<Address>([vaultPda(M, decoded.args.vaultIndex)]);
        for (let e = 0; e < decoded.args.ephemeralSigners; e++) allowed.add(ephemeralSignerPda(tx, e));
        innerSigners(inner, (s) => allowed.has(s));
        entry.innerMessage = inner;
        break;
      }
      case "config_transaction_create":
        is("transaction", transactionPda(M, idx()), "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        payloadIs(decoded.args.payload, want, "the config actions", i);
        break;
      case "proposal_create":
        if (decoded.args.transactionIndex !== idx()) refuse("wrongTransactionIndex", `proposal for ${decoded.args.transactionIndex}, shown ${idx()}`, i);
        // a draft cannot be approved and needs proposal_activate, which no action uses
        if (decoded.args.draft) refuse("squadsInstructionNotAllowed", "a draft proposal", i);
        is("proposal", proposalPda(M, idx()), "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        break;
      case "proposal_approve":
      case "proposal_reject":
      case "proposal_cancel_v2":
        member("member");
        is("proposal", proposalPda(M, idx()), "wrongPda");
        if (decoded.name === "proposal_cancel_v2") system();
        if (account?.kind === "batch") {
          if (decoded.args.memo !== null) refuse("instructionDataMalformed", "a Batch vote cannot include a memo", i);
          if (new Set(ix.accountIndexes).size !== n || ix.accountIndexes.includes(ix.programIdIndex) ||
              isWritableIndex(m, ix.programIdIndex) || isWritableIndex(m, at["multisig"]!) ||
              (decoded.name === "proposal_cancel_v2" && isWritableIndex(m, at["systemProgram"]!))) {
            refuse("wrongAccount", "a Batch vote needs distinct roles and only the member and proposal writable", i);
          }
        }
        break;
      case "vault_transaction_execute":
        is("proposal", proposalPda(M, idx()), "wrongPda");
        is("transaction", transactionPda(M, idx()), "wrongPda");
        member("member");
        break;
      case "config_transaction_execute":
        member("member");
        is("proposal", proposalPda(M, idx()), "wrongPda");
        is("transaction", transactionPda(M, idx()), "wrongPda");
        // optional accounts: a present but absent one carries the program id
        if (acc["rentPayer"] !== undefined && acc["rentPayer"] !== SQUADS_PROGRAM_ID) member("rentPayer");
        if (acc["systemProgram"] !== undefined && acc["systemProgram"] !== SQUADS_PROGRAM_ID) system();
        break;
      case "transaction_buffer_create":
      case "transaction_buffer_extend": {
        member("creator");
        const chunk = decoded.args.buffer;
        if (decoded.name === "transaction_buffer_create") {
          const a = decoded.args;
          is("transactionBuffer", transactionBufferPda(M, K, a.bufferIndex), "wrongPda");
          member("rentPayer");
          system();
          vaultIs(a.vaultIndex);
          if (a.finalBufferSize > MAX_BUFFER_SIZE || chunk.length > a.finalBufferSize) {
            refuse("instructionDataMalformed", `buffer ${chunk.length} of ${a.finalBufferSize} bytes, limit ${MAX_BUFFER_SIZE}`, i);
          }
          if (hex(a.finalBufferHash) !== want.hash) refuse("declarationMismatch", `the buffer would be locked to ${hex(a.finalBufferHash)}, the payload shown hashes to ${want.hash}`, i);
        } else if (findTransactionBufferIndex(M, K, acc["transactionBuffer"] as Address) === null) {
          refuse("wrongPda", `${acc["transactionBuffer"]} is not a buffer of the connected key`, i);
        }
        // The checks run on the complete message, never on a chunk.
        const full = options.vaultMessage;
        if (!(full instanceof Uint8Array)) return refuse("innerMessageMalformed", "a buffer step needs the complete vault message the device built", i);
        payloadIs(full, want, "the complete vault message", i);
        if (decoded.name === "transaction_buffer_create") {
          if (full.length !== decoded.args.finalBufferSize) refuse("instructionDataMalformed", `final size ${decoded.args.finalBufferSize}, the message has ${full.length} bytes`, i);
          if (!equalBytes(full.subarray(0, chunk.length), chunk)) refuse("instructionDataMalformed", "the first chunk is not the start of the message", i);
        } else if (chunk.length === 0 || !containsAt(full, chunk, 1)) {
          refuse("instructionDataMalformed", "the chunk is not a later part of the message", i);
        }
        const inner = decodeVaultMessage(full, i);
        // The ephemeral signer count is fixed only at the create from the buffer, which checks it exactly.
        const vault = vaultPda(M, want.vaultIndex as number);
        const tx = transactionPda(M, idx());
        innerSigners(inner, (s) => s === vault || isEphemeralSigner(tx, s));
        entry.innerMessage = inner;
        break;
      }
      case "transaction_buffer_close": {
        member("creator");
        if (!(options.transactionBuffer instanceof Uint8Array)) refuse("innerMessageMalformed", "closing a buffer needs the buffer account the device read", i);
        const buf = decodeTransactionBuffer(options.transactionBuffer);
        if (buf.multisig !== M) refuse("wrongMultisig", `the buffer belongs to ${buf.multisig}`, i);
        if (buf.creator !== K) refuse("wrongPda", `the buffer was created by ${buf.creator}`, i);
        is("transactionBuffer", transactionBufferPda(M, K, buf.bufferIndex), "wrongPda");
        vaultIs(buf.vaultIndex);
        if (hex(buf.finalBufferHash) !== want.hash) refuse("declarationMismatch", `the buffer is locked to ${hex(buf.finalBufferHash)}, shown ${want.hash}`, i);
        break;
      }
      case "vault_transaction_accounts_close":
      case "config_transaction_accounts_close":
        is("proposal", proposalPda(M, idx()), "wrongPda");
        is("transaction", transactionPda(M, idx()), "wrongPda");
        system();
        break;
    }
    squads.push(entry);
  }
  // the second signer of a squadron creation is its create key and nothing else
  for (const s of signers) {
    if (s !== K && s !== createKey) refuse("unexpectedSigner", `${s} is neither the connected key nor the create key`);
  }
  parsed.signatures.forEach((sig, j) => {
    if (j > 0 && signers[j] !== createKey && !isEmptySignature(sig)) refuse("unexpectedSignature", `slot ${j} is signed`);
  });

  // 5. compute budget
  const declaredLimit = prepared.computeUnitLimit;
  if (!Number.isInteger(declaredLimit) || declaredLimit < 0 || declaredLimit > MAX_COMPUTE_UNITS) {
    refuse("computeBudgetMismatch", `declared limit ${String(declaredLimit)} is not 0 to ${MAX_COMPUTE_UNITS}`);
  }
  const declaredHeap = prepared.heapBytes ?? 0;
  if (declaredHeap !== 0 && !validHeap(declaredHeap)) refuse("computeBudgetMismatch", `declared heap ${String(declaredHeap)} is not a valid heap frame`);
  const cb: CheckedTx["computeBudget"] = { priorityFeeLamports: "0" };
  const seenCb = new Set<number>();
  let price = 0n;
  for (const i of budget) {
    const ix = m.instructions[i]!;
    const d = ix.data;
    const tag = d[0];
    if (ix.accountIndexes.length !== 0 || tag === undefined) refuse("computeBudgetMismatch", "a compute budget instruction with accounts or no data", i);
    if (seenCb.has(tag)) refuse("computeBudgetMismatch", `compute budget instruction ${tag} appears twice`, i);
    seenCb.add(tag);
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (tag === 1 && d.length === 5) {
      cb.heapBytes = view.getUint32(1, true);
      if (!validHeap(cb.heapBytes)) refuse("computeBudgetMismatch", `heap frame of ${cb.heapBytes} bytes`, i);
    } else if (tag === 2 && d.length === 5) {
      cb.unitLimit = view.getUint32(1, true);
      if (cb.unitLimit === 0 || cb.unitLimit > MAX_COMPUTE_UNITS) refuse("computeBudgetMismatch", `compute unit limit ${cb.unitLimit}`, i);
    } else if (tag === 3 && d.length === 9) {
      price = view.getBigUint64(1, true);
      cb.unitPriceMicroLamports = price.toString();
    } else if (tag === 4 && d.length === 5) {
      cb.loadedAccountsDataSizeLimit = view.getUint32(1, true);
      if (cb.loadedAccountsDataSizeLimit === 0) refuse("computeBudgetMismatch", "a loaded accounts data size limit of 0 fails every transaction", i);
    } else refuse("computeBudgetMismatch", `compute budget instruction ${tag} of ${d.length} bytes`, i);
  }
  if (declaredLimit > 0 ? cb.unitLimit !== declaredLimit : cb.unitLimit !== undefined) {
    refuse("computeBudgetMismatch", `limit ${String(cb.unitLimit)}, declared ${declaredLimit}`);
  }
  if (declaredHeap > 0 ? cb.heapBytes !== declaredHeap : cb.heapBytes !== undefined) {
    refuse("computeBudgetMismatch", `heap ${String(cb.heapBytes)}, declared ${declaredHeap}`);
  }
  // Without a limit instruction the runtime allows 200,000 units per instruction and, with
  // reserve_minimal_cus_for_builtin_instructions, 3,000 per compute budget instruction.
  const nonBudget = m.instructions.length - budget.length;
  const units = BigInt(cb.unitLimit ?? Math.min(MAX_COMPUTE_UNITS, 200_000 * nonBudget + 3_000 * budget.length));
  const fee = (price * units + 999_999n) / 1_000_000n;
  cb.priorityFeeLamports = fee.toString();
  const maxFee = options.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS;
  if (fee > maxFee) refuse("priorityFeeTooHigh", `${fee} lamports, ceiling ${maxFee}`);

  return {
    action,
    purpose,
    bytes: parsed.bytes,
    size: parsed.bytes.length,
    version: m.version,
    feePayer,
    signers,
    message: m,
    squads,
    prelude,
    computeBudget: cb,
  };
}

/** Whether `part` occurs in `whole` at an offset of at least `from`. */
function containsAt(whole: Uint8Array, part: Uint8Array, from: number): boolean {
  outer: for (let o = from; o + part.length <= whole.length; o++) {
    for (let j = 0; j < part.length; j++) if (whole[o + j] !== part[j]) continue outer;
    return true;
  }
  return false;
}

function isEphemeralSigner(transaction: Address, s: Address): boolean {
  for (let e = 0; e < 256; e++) if (ephemeralSignerPda(transaction, e) === s) return true;
  return false;
}

/**
 * Applies the section 3.3 rule to a prepared transaction for the key that is about to sign it, bound to
 * `intent`, what the person was shown. Never throws: the answer is the checked transaction or one
 * typed refusal.
 */
export function verifyPrepared(prepared: PreparedTx, connectedKey: Address, intent: SignIntent, options: VerifyOptions = {}): TxCheckResult {
  try {
    return { ok: true, tx: check(prepared, connectedKey, intent, options ?? {}) };
  } catch (e) {
    return { ok: false, refusal: toRefusal(e) };
  }
}

/** As `verifyPrepared`, but throws `TxRefusedError` on a refusal. */
export function assertPrepared(prepared: PreparedTx, connectedKey: Address, intent: SignIntent, options: VerifyOptions = {}): CheckedTx {
  const r = verifyPrepared(prepared, connectedKey, intent, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);
  return r.tx;
}
