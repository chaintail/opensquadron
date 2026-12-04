/**
 * `verifyPrepared`: the rule of PLAN section 3.3 applied to any `PreparedTx` before a wallet or a
 * server-held key signs it.
 *
 * 1. Canonical decode and byte-exact re-encode; nothing after the message; at most 1,232 bytes.
 * 2. The fee payer and every required signer are the connected key (plus the create key, only when
 *    creating a squadron), and no slot but the create key's arrives signed.
 * 3. Every instruction is on the allow-list for the stated purpose: ComputeBudget, the Squads
 *    instructions of that purpose in order, and, before an execute only, declared prelude programs
 *    that never name a signer.
 * 4. Every Squads account is re-derived here: multisig, transaction, proposal, buffer, program
 *    config; the vault message may only need the vault's and its ephemeral signers' signatures.
 * 5. What the transaction declares about itself (fee payer, signers, Squads instruction list,
 *    compute limit, heap) matches its bytes.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, PreparedTxPurpose, U64 } from "@opensquadron/contracts";
import { PREPARED_TX_PURPOSES } from "@opensquadron/contracts";
import { equalBytes, fromBase64, tryAddressBytes } from "./bytes.ts";
import { refusal, refuse, isTxRefusedError } from "./refusal.ts";
import type { TxRefusal } from "./refusal.ts";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  HAS_REMAINING_ACCOUNTS,
  MAX_BUFFER_SIZE,
  SQUADS_ACCOUNTS,
  SQUADS_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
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
import { PACKET_DATA_SIZE, isEmptySignature, isSignerIndex, parseTransaction, signerKeys, staticKeyAt } from "./wire.ts";
import type { ParsedMessage, ParsedTransaction } from "./wire.ts";

/** Default ceiling on the priority fee one transaction may charge its fee payer: 0.005 SOL. */
export const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 5_000_000n;

export interface VerifyOptions {
  /** Facts the device knows on its own (from its route, its two-endpoint read or its build call). */
  expect?: {
    multisig?: Address;
    transactionIndex?: U64;
    purpose?: PreparedTxPurpose;
  };
  /** Ceiling on compute unit price times compute unit limit, in lamports. */
  maxPriorityFeeLamports?: bigint;
}

export interface CheckedSquadsInstruction {
  /** Position in the outer message. */
  index: number;
  name: SquadsInstructionName;
  accounts: Record<string, Address>;
  /** Static keys passed after the fixed accounts (execute only). */
  remaining: (Address | null)[];
  decoded: SquadsArgs;
  /** The proposed vault message, for `vault_transaction_create`. */
  innerMessage?: VaultMessage;
}

export interface CheckedTx {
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

// ---- the allow-list per purpose ----

interface PurposeRule {
  /** Squads instruction slots in order; each slot is used at most once. */
  slots: SquadsInstructionName[][];
  /** The first slot must be used. */
  firstRequired: boolean;
  /** Prelude programs may run before an execute in this purpose. */
  prelude: boolean;
}

const PURPOSE_RULES: Record<PreparedTxPurpose, PurposeRule> = {
  "squadron.create": { slots: [["multisig_create_v2"]], firstRequired: true, prelude: false },
  "proposal.create": {
    slots: [["vault_transaction_create", "vault_transaction_create_from_buffer", "config_transaction_create"], ["proposal_create"], ["proposal_approve"]],
    firstRequired: false,
    prelude: false,
  },
  "proposal.vote": {
    slots: [["proposal_approve", "proposal_reject", "proposal_cancel_v2"], ["vault_transaction_execute", "config_transaction_execute"]],
    firstRequired: true,
    prelude: true,
  },
  "proposal.execute": { slots: [["vault_transaction_execute", "config_transaction_execute"]], firstRequired: true, prelude: true },
  "buffer.step": { slots: [["transaction_buffer_create", "transaction_buffer_extend"]], firstRequired: true, prelude: false },
  "accounts.close": {
    slots: [["vault_transaction_accounts_close", "config_transaction_accounts_close", "transaction_buffer_close"]],
    firstRequired: true,
    prelude: false,
  },
};

/** The Squads instruction names a purpose may contain. */
export function allowedSquadsInstructions(purpose: PreparedTxPurpose): SquadsInstructionName[] {
  return PURPOSE_RULES[purpose].slots.flat();
}

function checkGrammar(purpose: PreparedTxPurpose, found: { name: SquadsInstructionName; index: number }[]): void {
  const rule = PURPOSE_RULES[purpose];
  const allowed = new Set(rule.slots.flat());
  if (found.length === 0) refuse("squadsInstructionOrder", `a ${purpose} transaction holds no Squads instruction`);
  let next = 0;
  for (const f of found) {
    if (!allowed.has(f.name)) refuse("squadsInstructionNotAllowed", `${f.name} in a ${purpose} transaction`, f.index);
    let slot = -1;
    for (let j = next; j < rule.slots.length; j++) {
      if ((rule.slots[j] as SquadsInstructionName[]).includes(f.name)) {
        slot = j;
        break;
      }
    }
    if (slot < 0) refuse("squadsInstructionOrder", `${f.name} is repeated or out of order`, f.index);
    if (rule.firstRequired && next === 0 && slot !== 0) refuse("squadsInstructionOrder", `${f.name} comes without the instruction it follows`, f.index);
    next = slot + 1;
  }
  const names = found.map((f) => f.name);
  if (purpose === "proposal.create" && names.includes("proposal_approve") && !names.includes("proposal_create")) {
    refuse("squadsInstructionOrder", "an approval inside a proposal transaction needs the proposal it approves");
  }
  if (purpose === "proposal.vote" && names.length > 1 && names[0] !== "proposal_approve") {
    refuse("squadsInstructionOrder", `an execute may only follow an approval, not ${names[0]}`);
  }
}

// ---- helpers ----

const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;

function parseU64(text: string | undefined, what: string): bigint {
  if (text === undefined || !U64_TEXT.test(text) || BigInt(text) > U64_MAX) refuse("declarationMismatch", `${what} is not a u64`);
  return BigInt(text);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return s.size === a.length && b.every((x) => s.has(x));
}

function decodePrepared(prepared: PreparedTx): ParsedTransaction {
  if (typeof prepared.txB64 !== "string") refuse("malformed", "txB64 is missing");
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

// ---- the rule ----

function check(prepared: PreparedTx, connectedKey: Address, options: VerifyOptions): CheckedTx {
  const K = connectedKey;
  if (tryAddressBytes(K) === null) refuse("wrongFeePayer", "the connected key is not an address");
  const purpose = prepared.purpose;
  if (!(PREPARED_TX_PURPOSES as readonly string[]).includes(purpose)) refuse("declarationMismatch", `unknown purpose ${String(purpose)}`);
  const expect = options.expect ?? {};
  if (expect.purpose !== undefined && expect.purpose !== purpose) refuse("declarationMismatch", `purpose ${purpose}, expected ${expect.purpose}`);
  const M = prepared.multisig;
  if (typeof M !== "string" || tryAddressBytes(M) === null) refuse("declarationMismatch", "multisig is not an address");
  if (expect.multisig !== undefined && expect.multisig !== M) refuse("wrongMultisig", `declared ${M}, expected ${expect.multisig}`);
  if (expect.transactionIndex !== undefined && expect.transactionIndex !== prepared.transactionIndex) {
    refuse("wrongTransactionIndex", `declared ${String(prepared.transactionIndex)}, expected ${expect.transactionIndex}`);
  }

  // 1. bytes
  const parsed = decodePrepared(prepared);
  const m = parsed.message;

  // 2. fee payer and signers
  const feePayer = m.staticKeys[0] as Address;
  if (feePayer !== K) refuse("wrongFeePayer", `the message is paid by ${feePayer}`);
  if (prepared.feePayer !== K) refuse("wrongFeePayer", `declared fee payer ${prepared.feePayer}`);
  const signers = signerKeys(m);
  const maxSigners = purpose === "squadron.create" ? 2 : 1;
  if (signers.length > maxSigners) refuse("unexpectedSigner", `signers ${signers.join(", ")}`);
  if (!Array.isArray(prepared.requiredSigners) || !sameSet(prepared.requiredSigners, signers)) {
    refuse("declarationMismatch", `declared signers ${String(prepared.requiredSigners)}, message signers ${signers.join(", ")}`);
  }
  if (!isEmptySignature(parsed.signatures[0] as Uint8Array)) refuse("unexpectedSignature", "the connected key's slot is already signed");

  // 3. instruction allow-list
  const declaredPrelude = Array.isArray(prepared.preludePrograms) ? prepared.preludePrograms : [];
  for (const p of declaredPrelude) {
    if (p === SQUADS_PROGRAM_ID || p === COMPUTE_BUDGET_PROGRAM_ID || p === SYSTEM_PROGRAM_ID || tryAddressBytes(p) === null) {
      refuse("declarationMismatch", `${p} cannot be a prelude program`);
    }
  }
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
    } else if (declaredPrelude.includes(programId)) {
      prelude.push({ index: i, programId });
    } else {
      refuse("instructionNotAllowed", `program ${programId}`, i);
    }
  });
  checkGrammar(purpose, found);
  const names = found.map((f) => f.name);
  if (!Array.isArray(prepared.squadsInstructions) || prepared.squadsInstructions.join(",") !== names.join(",")) {
    refuse("declarationMismatch", `declared ${String(prepared.squadsInstructions)}, found ${names.join(",")}`);
  }
  const hasExecute = names.includes("vault_transaction_execute") || names.includes("config_transaction_execute");
  const firstSquads = (found[0] as { index: number }).index;
  for (const p of prelude) {
    if (!PURPOSE_RULES[purpose].prelude || !hasExecute) refuse("preludeNotAllowed", `${p.programId} without an execute`, p.index);
    if (p.index > firstSquads) refuse("preludeNotAllowed", `${p.programId} after the Squads instruction`, p.index);
    const ix = m.instructions[p.index]!;
    for (const a of ix.accountIndexes) if (isSignerIndex(m, a)) refuse("preludeTouchesSigner", `${m.staticKeys[a]}`, p.index);
  }
  if (m.lookups.length > 0 && !names.includes("vault_transaction_execute")) {
    refuse("lookupTableNotAllowed", `${m.lookups.length} lookup tables in a ${purpose} transaction`);
  }

  // 4. Squads accounts and arguments
  let createKey: Address | null = null;
  let indexCache: bigint | null = null;
  const index = (): bigint => {
    if (indexCache === null) indexCache = parseU64(prepared.transactionIndex, "transactionIndex");
    return indexCache;
  };
  const squads: CheckedSquadsInstruction[] = [];
  for (const f of found) {
    const ix = m.instructions[f.index]!;
    const i = f.index;
    const layout = SQUADS_ACCOUNTS[f.name];
    if (layout === undefined) return refuse("squadsInstructionNotAllowed", f.name, i);
    const withRemaining = HAS_REMAINING_ACCOUNTS.includes(f.name);
    if (withRemaining ? ix.accountIndexes.length < layout.length : ix.accountIndexes.length !== layout.length) {
      refuse("wrongAccount", `${f.name} takes ${layout.length} accounts, found ${ix.accountIndexes.length}`, i);
    }
    const acc: Record<string, Address> = {};
    layout.forEach((n, j) => {
      const key = staticKeyAt(m, ix.accountIndexes[j] as number);
      if (key === null) refuse("lookupTableNotAllowed", `${f.name} ${n} is loaded from a lookup table`, i);
      acc[n] = key;
    });
    const remainingIdx = ix.accountIndexes.slice(layout.length);
    for (const a of remainingIdx) if (isSignerIndex(m, a)) refuse("signerInRemainingAccounts", `${m.staticKeys[a]}`, i);
    const decoded = decodeSquadsArgs(f.name, ix.data, i);
    const entry: CheckedSquadsInstruction = { index: i, name: f.name, accounts: acc, remaining: remainingIdx.map((a) => staticKeyAt(m, a)), decoded };

    const is = (n: string, want: Address, code: "wrongMultisig" | "wrongPda" | "wrongMember" | "wrongAccount") => {
      if (acc[n] !== want) refuse(code, `${f.name} ${n} is ${acc[n]}, derived ${want}`, i);
    };
    const member = (n: string) => is(n, K, "wrongMember");
    const system = () => is("systemProgram", SYSTEM_PROGRAM_ID, "wrongAccount");

    if (f.name !== "multisig_create_v2") is("multisig", M, "wrongMultisig");
    switch (decoded.name) {
      case "multisig_create_v2": {
        is("programConfig", programConfigPda(), "wrongPda");
        createKey = acc["createKey"] as Address;
        is("multisig", M, "wrongMultisig");
        is("multisig", multisigPda(createKey), "wrongPda");
        member("creator");
        system();
        if (!isSignerIndex(m, ix.accountIndexes[3] as number)) refuse("wrongAccount", "the create key does not sign", i);
        if (decoded.args.configAuthority !== null) refuse("controlledMultisig", `config authority ${decoded.args.configAuthority}`, i);
        break;
      }
      case "vault_transaction_create":
      case "vault_transaction_create_from_buffer": {
        const tx = transactionPda(M, index());
        is("transaction", tx, "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        if (decoded.name === "vault_transaction_create") {
          const inner = decodeVaultMessage(decoded.args.transactionMessage, i);
          const vault = vaultPda(M, decoded.args.vaultIndex);
          const allowed = new Set<Address>([vault]);
          for (let e = 0; e < decoded.args.ephemeralSigners; e++) allowed.add(ephemeralSignerPda(tx, e));
          for (const s of inner.accountKeys.slice(0, inner.numSigners)) {
            if (!allowed.has(s)) refuse("innerSignerNotVault", `${s} would have to sign the execute`, i);
          }
          entry.innerMessage = inner;
        } else {
          const msg = decoded.args.transactionMessage;
          if (msg.length !== 6 || msg.some((b) => b !== 0)) refuse("instructionDataMalformed", "a message from a buffer must be six zero bytes", i);
          member("bufferCreator");
          if (findTransactionBufferIndex(M, K, acc["transactionBuffer"] as Address) === null) {
            refuse("wrongPda", `${acc["transactionBuffer"]} is not a buffer of the connected key`, i);
          }
        }
        break;
      }
      case "config_transaction_create":
        is("transaction", transactionPda(M, index()), "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        break;
      case "proposal_create":
        if (decoded.args.transactionIndex !== index()) {
          refuse("wrongTransactionIndex", `proposal for ${decoded.args.transactionIndex}, declared ${index()}`, i);
        }
        is("proposal", proposalPda(M, index()), "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        break;
      case "proposal_approve":
      case "proposal_reject":
      case "proposal_cancel_v2":
        member("member");
        is("proposal", proposalPda(M, index()), "wrongPda");
        if (decoded.name === "proposal_cancel_v2") system();
        break;
      case "vault_transaction_execute":
        is("proposal", proposalPda(M, index()), "wrongPda");
        is("transaction", transactionPda(M, index()), "wrongPda");
        member("member");
        break;
      case "config_transaction_execute":
        member("member");
        is("proposal", proposalPda(M, index()), "wrongPda");
        is("transaction", transactionPda(M, index()), "wrongPda");
        // optional accounts: absent ones carry the program id
        if (acc["rentPayer"] !== SQUADS_PROGRAM_ID) member("rentPayer");
        if (acc["systemProgram"] !== SQUADS_PROGRAM_ID) system();
        break;
      case "transaction_buffer_create": {
        const a = decoded.args;
        is("transactionBuffer", transactionBufferPda(M, K, a.bufferIndex), "wrongPda");
        member("creator");
        member("rentPayer");
        system();
        if (a.finalBufferSize > MAX_BUFFER_SIZE || a.buffer.length > a.finalBufferSize) {
          refuse("instructionDataMalformed", `buffer ${a.buffer.length} of ${a.finalBufferSize} bytes, limit ${MAX_BUFFER_SIZE}`, i);
        }
        break;
      }
      case "transaction_buffer_extend":
      case "transaction_buffer_close":
        member("creator");
        if (findTransactionBufferIndex(M, K, acc["transactionBuffer"] as Address) === null) {
          refuse("wrongPda", `${acc["transactionBuffer"]} is not a buffer of the connected key`, i);
        }
        break;
      case "vault_transaction_accounts_close":
      case "config_transaction_accounts_close":
        is("proposal", proposalPda(M, index()), "wrongPda");
        is("transaction", transactionPda(M, index()), "wrongPda");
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
    if (tag === 1 && d.length === 5) cb.heapBytes = view.getUint32(1, true);
    else if (tag === 2 && d.length === 5) cb.unitLimit = view.getUint32(1, true);
    else if (tag === 3 && d.length === 9) {
      price = view.getBigUint64(1, true);
      cb.unitPriceMicroLamports = price.toString();
    } else if (tag === 4 && d.length === 5) cb.loadedAccountsDataSizeLimit = view.getUint32(1, true);
    else refuse("computeBudgetMismatch", `compute budget instruction ${tag} of ${d.length} bytes`, i);
  }
  const declaredLimit = prepared.computeUnitLimit;
  if (declaredLimit > 0 ? cb.unitLimit !== declaredLimit : cb.unitLimit !== undefined) {
    refuse("computeBudgetMismatch", `limit ${String(cb.unitLimit)}, declared ${declaredLimit}`);
  }
  const declaredHeap = prepared.heapBytes ?? 0;
  if (declaredHeap > 0 ? cb.heapBytes !== declaredHeap : cb.heapBytes !== undefined) {
    refuse("computeBudgetMismatch", `heap ${String(cb.heapBytes)}, declared ${declaredHeap}`);
  }
  const nonBudget = m.instructions.length - budget.length;
  const units = BigInt(cb.unitLimit ?? Math.min(1_400_000, 200_000 * nonBudget));
  const fee = (price * units + 999_999n) / 1_000_000n;
  cb.priorityFeeLamports = fee.toString();
  const maxFee = options.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS;
  if (fee > maxFee) refuse("priorityFeeTooHigh", `${fee} lamports, ceiling ${maxFee}`);

  return {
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

/**
 * Applies the section 3.3 rule to a prepared transaction for the key that is about to sign it.
 * Never throws: the answer is the checked transaction or one typed refusal.
 */
export function verifyPrepared(prepared: PreparedTx, connectedKey: Address, options: VerifyOptions = {}): TxCheckResult {
  try {
    return { ok: true, tx: check(prepared, connectedKey, options) };
  } catch (e) {
    return { ok: false, refusal: toRefusal(e) };
  }
}

/** As `verifyPrepared`, but throws `TxRefusedError` on a refusal. */
export function assertPrepared(prepared: PreparedTx, connectedKey: Address, options: VerifyOptions = {}): CheckedTx {
  const r = verifyPrepared(prepared, connectedKey, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);
  return r.tx;
}
