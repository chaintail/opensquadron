/**
 * Local wire-transaction decoder, verifier, and guarded Playwright Wallet-Standard bridge
 * for `--mode create-dry` and `--mode create-live`.
 *
 * Decodes every `signTransaction` payload with `@opensquadron/txcheck`, `@opensquadron/decode`,
 * and `@opensquadron/squads`, checks every instruction, account, member, permission mask,
 * threshold, time lock, config authority, rent collector, create key + Ed25519 signature,
 * derived multisig PDA (including against what the screen displayed), chain ProgramConfig
 * treasury & creation fee, fee payer, recent blockhash confirmed on both endpoints, compute
 * budget bounds, and lamports cost cap.
 */
import { createPublicKey, verify as ed25519Verify } from "node:crypto";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";
import type { Address, PreparedTx, SignIntent, U64 } from "@opensquadron/contracts";
import { decodeInstruction } from "@opensquadron/decode";
import {
  multisigPda as squadsMultisigPda,
  programConfigPda as squadsProgramConfigPda,
  SQUADS_PROGRAM_ID as SQUADS_PKG_PROGRAM_ID,
  vaultPda as squadsVaultPda,
} from "@opensquadron/squads";
import {
  multisigPda,
  PACKET_DATA_SIZE,
  parseTransaction,
  programConfigPda,
  sha256Hex,
  SQUADS_PROGRAM_ID,
  squadsInstructionName,
  vaultPda,
  verifyPrepared,
} from "@opensquadron/txcheck";
import type { CheckedTx, SquadsInstructionName } from "@opensquadron/txcheck";

const COMPUTE_BUDGET_PROGRAM_ID: Address = "ComputeBudget111111111111111111111111111111";
const SYSTEM_PROGRAM_ID: Address = "11111111111111111111111111111111";
const MULTISIG_CREATE_V2_ACCOUNTS = [
  "programConfig",
  "treasury",
  "multisig",
  "createKey",
  "creator",
  "systemProgram",
] as const;

interface DecodedCreateV2Args {
  readonly configAuthority: Address | null;
  readonly threshold: number;
  readonly members: readonly { readonly key: Address; readonly mask: number }[];
  readonly timeLock: number;
  readonly rentCollector: Address | null;
  readonly memo: string | null;
}

/** Strict Borsh decoder for `multisig_create_v2` instruction data (8-byte disc + args, no trailing bytes). */
function decodeMultisigCreateV2Data(data: Uint8Array): DecodedCreateV2Args {
  if (data.length < 19) throw new Error("multisig_create_v2 data too short");
  let pos = 8;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const readU8 = (): number => {
    if (pos + 1 > data.length) throw new Error("unexpected end of multisig_create_v2 data");
    return data[pos++]!;
  };
  const readU16 = (): number => {
    if (pos + 2 > data.length) throw new Error("unexpected end of multisig_create_v2 data");
    const v = view.getUint16(pos, true);
    pos += 2;
    return v;
  };
  const readU32 = (): number => {
    if (pos + 4 > data.length) throw new Error("unexpected end of multisig_create_v2 data");
    const v = view.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const readPubkey = (): Address => {
    if (pos + 32 > data.length) throw new Error("unexpected end of multisig_create_v2 pubkey");
    const pk = new PublicKey(data.subarray(pos, pos + 32)).toBase58();
    pos += 32;
    return pk;
  };
  const readOptPubkey = (): Address | null => {
    const tag = readU8();
    if (tag === 0) return null;
    if (tag === 1) return readPubkey();
    throw new Error(`invalid Option tag ${tag}`);
  };
  const configAuthority = readOptPubkey();
  const threshold = readU16();
  const memberCount = readU32();
  if (memberCount > 1024) throw new Error(`implausible member count ${memberCount}`);
  const members: { key: Address; mask: number }[] = [];
  for (let i = 0; i < memberCount; i++) {
    const key = readPubkey();
    const mask = readU8();
    members.push({ key, mask });
  }
  const timeLock = readU32();
  const rentCollector = readOptPubkey();
  const memoTag = readU8();
  let memo: string | null = null;
  if (memoTag === 1) {
    const memoLen = readU32();
    if (pos + memoLen > data.length) throw new Error("memo exceeds instruction data");
    memo = new TextDecoder().decode(data.subarray(pos, pos + memoLen));
    pos += memoLen;
  } else if (memoTag !== 0) {
    throw new Error(`invalid memo Option tag ${memoTag}`);
  }
  if (pos !== data.length) throw new Error(`trailing ${data.length - pos} bytes in multisig_create_v2`);
  return { configAuthority, threshold, members, timeLock, rentCollector, memo };
}
import { encodeBase58 } from "../../../e2e/support/wallet.ts";
import { formatLamportsToSol } from "../caps.ts";
import type { BlockhashValidityCheck } from "./chain.ts";

/** Default max lamports cap for squadron creation (0.01 SOL). */
export const CREATE_DEFAULT_MAX_LAMPORTS: U64 = "10000000";
/** Hard upper ceiling for squadron creation covering rent, creation fee, and fees (0.02 SOL). */
export const CREATE_HARD_MAX_LAMPORTS: U64 = "20000000";
/** Base Solana network fee per required signature (5,000 lamports). */
export const BASE_FEE_PER_SIG_LAMPORTS = 5_000n;
/** Default max priority fee per creation transaction (0.00002 SOL). */
export const CREATE_DEFAULT_MAX_PRIORITY_FEE_LAMPORTS: U64 = "20000";
/** Hard max priority fee ceiling (0.00005 SOL). */
export const CREATE_HARD_MAX_PRIORITY_FEE_LAMPORTS: U64 = "50000";
/** Maximum compute units allowed by Solana runtime / app bounds. */
export const CREATE_MAX_COMPUTE_UNITS = 1_400_000;

export interface ExpectedCreateMember {
  readonly key: Address;
  readonly initiate: boolean;
  readonly vote: boolean;
  readonly execute: boolean;
}

export interface ExpectedCreateAction {
  readonly creator: Address;
  readonly members: readonly ExpectedCreateMember[];
  readonly threshold: number;
  readonly timeLockSec: number;
  readonly rentCollector: "vault0" | Address | null;
  readonly programConfig: {
    readonly treasury: Address;
    readonly creationFeeLamports: U64;
  };
  readonly multisigRentLamports: U64;
  readonly maxLamports: U64;
  readonly maxPriorityFeeLamports?: U64;
  /** Short multisig address shown in S04's SignSheet header (`shortKey(multisig)`), if captured. */
  readonly shownMultisigShort?: string;
}

export interface CreateVerificationPass {
  readonly ok: true;
  readonly messageHash: string;
  readonly wireSha256: string;
  readonly size: number;
  readonly feePayer: Address;
  readonly createKey: Address;
  readonly multisig: Address;
  readonly vault0: Address;
  readonly treasury: Address;
  readonly recentBlockhash: string;
  readonly blockhashConfirmedOnBoth?: boolean;
  readonly threshold: number;
  readonly timeLockSec: number;
  readonly configAuthority: Address | null;
  readonly rentCollector: Address | null;
  readonly members: readonly { readonly key: Address; readonly mask: number }[];
  readonly computeBudget: CheckedTx["computeBudget"];
  readonly computeBudgetCount: number;
  readonly creationFeeLamports: U64;
  readonly multisigRentLamports: U64;
  readonly baseFeeLamports: U64;
  readonly priorityFeeLamports: U64;
  readonly totalEstimatedLamports: U64;
  readonly totalEstimatedSol: string;
  readonly checked: CheckedTx;
}

export interface CreateVerificationRefusal {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
  readonly messageHash: string | null;
  readonly wireSha256: string;
  readonly size: number;
}

export type CreateVerificationResult = CreateVerificationPass | CreateVerificationRefusal;

export interface RecordedCreateWalletRequest {
  readonly at: string;
  readonly signer: Address;
  readonly verification: CreateVerificationResult;
  readonly signed: boolean;
  readonly signature?: string;
  readonly refusedReason?: string;
}

export class CreateWalletGuardError extends Error {
  readonly code: string;
  readonly verification?: CreateVerificationResult;
  constructor(code: string, message: string, verification?: CreateVerificationResult) {
    super(message);
    this.name = "CreateWalletGuardError";
    this.code = code;
    this.verification = verification;
  }
}

function shortKey4(key: Address): string {
  return key.length <= 9 ? key : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function memberMask(m: ExpectedCreateMember): number {
  return (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0);
}

/** Independently encodes Borsh `MultisigCreateArgsV2` without the memo from expected form values. */
export function buildExpectedCreatePayload(
  expected: Pick<ExpectedCreateAction, "members" | "threshold" | "timeLockSec" | "rentCollector">,
  multisig: Address,
): Uint8Array {
  const out: number[] = [0]; // config_authority: Option::None
  out.push(expected.threshold & 0xff, (expected.threshold >> 8) & 0xff);
  const len = expected.members.length;
  out.push(len & 0xff, (len >>> 8) & 0xff, (len >>> 16) & 0xff, (len >>> 24) & 0xff);
  for (const m of expected.members) {
    out.push(...new PublicKey(m.key).toBytes(), memberMask(m));
  }
  const lock = expected.timeLockSec;
  out.push(lock & 0xff, (lock >>> 8) & 0xff, (lock >>> 16) & 0xff, (lock >>> 24) & 0xff);
  if (expected.rentCollector === null) {
    out.push(0);
  } else {
    const collector =
      expected.rentCollector === "vault0" ? vaultPda(multisig, 0) : expected.rentCollector;
    out.push(1, ...new PublicKey(collector).toBytes());
  }
  return Uint8Array.from(out);
}

function verifyEd25519Sig(pubkey: Address, messageBytes: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 64 || signature.every((b) => b === 0)) return false;
  try {
    const rawKey = new PublicKey(pubkey).toBytes();
    const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(rawKey)]);
    const keyObj = createPublicKey({ format: "der", type: "spki", key: der });
    return ed25519Verify(null, Buffer.from(messageBytes), keyObj, Buffer.from(signature));
  } catch {
    return false;
  }
}

function extractComputeParams(parsed: ReturnType<typeof parseTransaction>): {
  computeUnitLimit: number;
  heapBytes?: number;
} {
  let computeUnitLimit = 0;
  let heapBytes: number | undefined;
  for (const ix of parsed.message.instructions) {
    const programId = parsed.message.staticKeys[ix.programIdIndex];
    if (programId !== COMPUTE_BUDGET_PROGRAM_ID) continue;
    const d = ix.data;
    if (d.length === 5 && d[0] === 2) {
      computeUnitLimit = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
    } else if (d.length === 5 && d[0] === 1) {
      heapBytes = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
    }
  }
  return heapBytes === undefined ? { computeUnitLimit } : { computeUnitLimit, heapBytes };
}

/**
 * Pure synchronous wire-transaction check for `multisig_create_v2`.
 * Decodes with `@opensquadron/txcheck`, `@opensquadron/decode`, and `@opensquadron/squads`,
 * checking every instruction, account, argument, create-key signature, derived multisig PDA,
 * compute budget bound, and lamports cost cap.
 */
export function inspectAndVerifyCreateRequest(
  txB64: string,
  expected: ExpectedCreateAction,
): CreateVerificationResult {
  let rawBytes: Uint8Array;
  try {
    rawBytes = Uint8Array.from(Buffer.from(txB64, "base64"));
  } catch {
    return {
      ok: false,
      code: "INVALID_BASE64",
      reason: "Wallet request is not valid base64",
      messageHash: null,
      wireSha256: sha256Hex(new TextEncoder().encode(txB64)),
      size: 0,
    };
  }
  const wireSha256 = sha256Hex(rawBytes);
  const size = rawBytes.length;

  const fail = (code: string, reason: string, messageHash: string | null): CreateVerificationRefusal => ({
    ok: false,
    code,
    reason,
    messageHash,
    wireSha256,
    size,
  });

  // Validate cap bounds up front so an oversized cap can never slip through.
  const maxLamports = BigInt(expected.maxLamports);
  if (maxLamports <= 0n || maxLamports > BigInt(CREATE_HARD_MAX_LAMPORTS)) {
    return fail(
      "LAMPORTS_CAP_INVALID",
      `maxLamports ${expected.maxLamports} must be in (0, ${CREATE_HARD_MAX_LAMPORTS}]`,
      null,
    );
  }
  const maxPriorityFee = BigInt(expected.maxPriorityFeeLamports ?? CREATE_DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
  if (maxPriorityFee < 0n || maxPriorityFee > BigInt(CREATE_HARD_MAX_PRIORITY_FEE_LAMPORTS)) {
    return fail(
      "PRIORITY_FEE_CAP_INVALID",
      `maxPriorityFeeLamports ${maxPriorityFee.toString()} must be in [0, ${CREATE_HARD_MAX_PRIORITY_FEE_LAMPORTS}]`,
      null,
    );
  }

  if (size === 0 || size > PACKET_DATA_SIZE) {
    return fail(
      "PACKET_SIZE_INVALID",
      `Serialized transaction size ${size} is out of bounds (1..${PACKET_DATA_SIZE})`,
      null,
    );
  }

  let parsed: ReturnType<typeof parseTransaction>;
  let vtx: VersionedTransaction;
  let messageBytes: Uint8Array;
  let messageHash: string;
  try {
    parsed = parseTransaction(rawBytes);
    vtx = VersionedTransaction.deserialize(rawBytes);
    messageBytes = vtx.message.serialize();
    messageHash = sha256Hex(messageBytes);
  } catch (e) {
    return fail(
      "WIRE_DECODE_FAILED",
      `Could not decode Solana transaction: ${e instanceof Error ? e.message : String(e)}`,
      null,
    );
  }

  if (parsed.message.lookups.length > 0) {
    return fail("LOOKUP_TABLE_NOT_ALLOWED", "Squadron creation must not use address lookup tables", messageHash);
  }

  // Classify every outer instruction; refuse any non-Squads / non-ComputeBudget program.
  const squadsIxs: { index: number; name: SquadsInstructionName; ix: (typeof parsed.message.instructions)[number] }[] = [];
  let computeBudgetCount = 0;

  for (let i = 0; i < parsed.message.instructions.length; i++) {
    const ix = parsed.message.instructions[i]!;
    const programId = parsed.message.staticKeys[ix.programIdIndex];
    if (!programId) {
      return fail("LOOKUP_PROGRAM_ID", `Instruction #${i} references an unresolved program ID`, messageHash);
    }
    if (programId === COMPUTE_BUDGET_PROGRAM_ID) {
      computeBudgetCount += 1;
      // Also decode ComputeBudget instruction via @opensquadron/decode to ensure it is recognized and safe.
      const decodedCb = decodeInstruction({
        programId,
        keys: ix.accountIndexes.map((idx) => ({
          pubkey: parsed.message.staticKeys[idx] ?? "",
          isSigner: idx < parsed.message.header.numRequiredSignatures,
          isWritable: false,
        })),
        dataB64: Buffer.from(ix.data).toString("base64"),
      });
      if (
        decodedCb.actions.length !== 1 ||
        decodedCb.actions[0]?.kind !== "compute.budget" ||
        decodedCb.flags.some((f) => f.severity === "danger")
      ) {
        return fail("INVALID_COMPUTE_BUDGET", `ComputeBudget instruction #${i} failed decode check`, messageHash);
      }
      continue;
    }
    if (programId === SQUADS_PROGRAM_ID && programId === SQUADS_PKG_PROGRAM_ID) {
      const name = squadsInstructionName(ix.data);
      if (!name) {
        return fail("UNKNOWN_SQUADS_IX", `Instruction #${i} is an unrecognized Squads instruction`, messageHash);
      }
      squadsIxs.push({ index: i, name, ix });
      continue;
    }
    return fail(
      "UNEXPECTED_PROGRAM",
      `Instruction #${i} invokes disallowed program ${programId} (expected only ${SQUADS_PROGRAM_ID} and optional ComputeBudget)`,
      messageHash,
    );
  }

  if (squadsIxs.length === 0) {
    return fail("MISSING_MULTISIG_CREATE_IX", "Transaction contains no Squads instruction", messageHash);
  }
  if (squadsIxs.length > 1) {
    return fail(
      "EXTRA_INSTRUCTION",
      `Expected exactly 1 Squads instruction (multisig_create_v2), got ${squadsIxs.length}: [${squadsIxs.map((s) => s.name).join(", ")}]`,
      messageHash,
    );
  }
  const createEntry = squadsIxs[0]!;
  if (createEntry.name !== "multisig_create_v2") {
    return fail(
      "UNEXPECTED_SQUADS_IX",
      `Expected multisig_create_v2, got ${createEntry.name}`,
      messageHash,
    );
  }

  // Check fixed accounts of multisig_create_v2.
  const layout = MULTISIG_CREATE_V2_ACCOUNTS;
  if (createEntry.ix.accountIndexes.length !== layout.length) {
    return fail(
      "WRONG_ACCOUNT_COUNT",
      `multisig_create_v2 expected ${layout.length} accounts, got ${createEntry.ix.accountIndexes.length}`,
      messageHash,
    );
  }
  const accounts: Record<string, Address> = {};
  for (let j = 0; j < layout.length; j++) {
    const idx = createEntry.ix.accountIndexes[j]!;
    const key = parsed.message.staticKeys[idx];
    if (!key) {
      return fail("MISSING_ACCOUNT_KEY", `multisig_create_v2 account ${layout[j]} not found in static keys`, messageHash);
    }
    accounts[layout[j]!] = key;
  }

  const feePayer = parsed.message.staticKeys[0];
  if (feePayer !== expected.creator || accounts.creator !== expected.creator) {
    return fail(
      "WRONG_FEE_PAYER",
      `Expected fee payer and creator ${expected.creator}, got feePayer=${String(feePayer)} creator=${String(accounts.creator)}`,
      messageHash,
    );
  }

  const expectedProgramConfig = programConfigPda();
  if (expectedProgramConfig !== squadsProgramConfigPda() || accounts.programConfig !== expectedProgramConfig) {
    return fail(
      "WRONG_PROGRAM_CONFIG",
      `Expected ProgramConfig ${expectedProgramConfig}, got ${String(accounts.programConfig)}`,
      messageHash,
    );
  }
  if (accounts.treasury !== expected.programConfig.treasury) {
    return fail(
      "TREASURY_MISMATCH",
      `Expected ProgramConfig treasury ${expected.programConfig.treasury}, got ${String(accounts.treasury)}`,
      messageHash,
    );
  }
  if (accounts.systemProgram !== SYSTEM_PROGRAM_ID) {
    return fail(
      "WRONG_SYSTEM_PROGRAM",
      `Expected System Program ${SYSTEM_PROGRAM_ID}, got ${String(accounts.systemProgram)}`,
      messageHash,
    );
  }

  const signers = parsed.message.staticKeys.slice(0, parsed.message.header.numRequiredSignatures);
  const createKey = accounts.createKey!;
  if (signers.length !== 2 || signers[0] !== expected.creator || signers[1] !== createKey) {
    return fail(
      "UNEXPECTED_SIGNERS",
      `Expected signers [${expected.creator}, ${createKey}], got [${signers.join(", ")}]`,
      messageHash,
    );
  }

  // Cross-check derived multisig PDA using BOTH @opensquadron/txcheck and @opensquadron/squads.
  const derivedMultisig = multisigPda(createKey);
  const derivedMultisigSquads = squadsMultisigPda(createKey);
  if (derivedMultisig !== derivedMultisigSquads || accounts.multisig !== derivedMultisig) {
    return fail(
      "WRONG_MULTISIG_PDA",
      `multisig account ${String(accounts.multisig)} does not match derived PDA ${derivedMultisig} for createKey ${createKey}`,
      messageHash,
    );
  }

  if (expected.shownMultisigShort !== undefined) {
    const expectedShort = shortKey4(derivedMultisig);
    const shownNorm = expected.shownMultisigShort.replace(/\s+/g, "").trim();
    if (shownNorm !== expectedShort && shownNorm !== derivedMultisig) {
      return fail(
        "SHOWN_ADDRESS_MISMATCH",
        `Screen showed multisig "${expected.shownMultisigShort}", derived ${expectedShort} (${derivedMultisig})`,
        messageHash,
      );
    }
  }

  // Creator slot must be unsigned; createKey slot must hold a valid Ed25519 signature over the exact message.
  const sig0 = parsed.signatures[0];
  const sig1 = parsed.signatures[1];
  if (!sig0 || sig0.some((b) => b !== 0)) {
    return fail("CREATOR_ALREADY_SIGNED", "Creator signature slot 0 must arrive empty before wallet signing", messageHash);
  }
  if (!sig1 || !verifyEd25519Sig(createKey, messageBytes, sig1)) {
    return fail("INVALID_CREATE_KEY_SIGNATURE", `Create key ${createKey} signature in slot 1 failed Ed25519 verification`, messageHash);
  }

  // Decode multisig_create_v2 instruction args and check every field explicitly.
  let a: DecodedCreateV2Args;
  try {
    a = decodeMultisigCreateV2Data(createEntry.ix.data);
  } catch (e) {
    return fail(
      "MALFORMED_CREATE_ARGS",
      `Could not decode multisig_create_v2 args: ${e instanceof Error ? e.message : String(e)}`,
      messageHash,
    );
  }

  if (a.configAuthority !== null && a.configAuthority !== SYSTEM_PROGRAM_ID) {
    return fail(
      "CONTROLLED_MULTISIG",
      `Expected autonomous multisig (configAuthority null), got ${a.configAuthority}`,
      messageHash,
    );
  }
  if (a.threshold !== expected.threshold) {
    return fail(
      "THRESHOLD_MISMATCH",
      `Decoded threshold ${a.threshold} !== expected ${expected.threshold}`,
      messageHash,
    );
  }
  if (a.timeLock !== expected.timeLockSec) {
    return fail(
      "TIMELOCK_MISMATCH",
      `Decoded timeLock ${a.timeLock} !== expected ${expected.timeLockSec}`,
      messageHash,
    );
  }
  const vault0 = vaultPda(derivedMultisig, 0);
  if (vault0 !== squadsVaultPda(derivedMultisig, 0)) {
    return fail("VAULT_PDA_MISMATCH", "Derived vault 0 PDA disagreed between txcheck and squads", messageHash);
  }
  const expectedRentCollector =
    expected.rentCollector === "vault0" ? vault0 : expected.rentCollector;
  if (a.rentCollector !== expectedRentCollector) {
    return fail(
      "RENT_COLLECTOR_MISMATCH",
      `Decoded rentCollector ${String(a.rentCollector)} !== expected ${String(expectedRentCollector)}`,
      messageHash,
    );
  }
  if (a.members.length !== expected.members.length) {
    return fail(
      "MEMBER_MISMATCH",
      `Decoded ${a.members.length} member(s), expected ${expected.members.length}`,
      messageHash,
    );
  }
  for (let i = 0; i < expected.members.length; i++) {
    const want = expected.members[i]!;
    const got = a.members[i]!;
    const wantMask = memberMask(want);
    if (got.key !== want.key || got.mask !== wantMask) {
      return fail(
        "MEMBER_MISMATCH",
        `Member #${i + 1} decoded (${got.key}, mask=${got.mask}) !== expected (${want.key}, mask=${wantMask})`,
        messageHash,
      );
    }
  }

  // Run repository's own verifyPrepared against an independently built SignIntent.
  const { computeUnitLimit, heapBytes } = extractComputeParams(parsed);
  if (computeUnitLimit > CREATE_MAX_COMPUTE_UNITS) {
    return fail(
      "COMPUTE_BUDGET_OUT_OF_BOUNDS",
      `Compute unit limit ${computeUnitLimit} exceeds maximum ${CREATE_MAX_COMPUTE_UNITS}`,
      messageHash,
    );
  }
  const syntheticPrepared: PreparedTx = {
    txB64,
    purpose: "squadron.create",
    multisig: derivedMultisig,
    feePayer: expected.creator,
    requiredSigners: [...signers],
    squadsInstructions: ["multisig_create_v2"],
    preludePrograms: [],
    computeUnitLimit,
    ...(heapBytes !== undefined ? { heapBytes } : {}),
    lastValidBlockHeight: 0,
  };
  const expectedPayload = buildExpectedCreatePayload(expected, derivedMultisig);
  const intent: SignIntent = {
    action: "squadron.create",
    multisig: derivedMultisig,
    vaultIndex: null,
    transactionIndex: null,
    payloadHash: sha256Hex(expectedPayload),
  };

  const vp = verifyPrepared(syntheticPrepared, expected.creator, intent, {
    maxPriorityFeeLamports: maxPriorityFee,
  });
  if (!vp.ok) {
    return fail(
      `TXCHECK_${vp.refusal.code.toUpperCase()}`,
      `verifyPrepared refused creation transaction: ${vp.refusal.code}: ${vp.refusal.detail}`,
      messageHash,
    );
  }

  // Check total cost (rent + creation fee + base tx fee + priority fee) against --max-lamports cap.
  const creationFeeLamports = BigInt(expected.programConfig.creationFeeLamports);
  const multisigRentLamports = BigInt(expected.multisigRentLamports);
  const baseFeeLamports = BigInt(signers.length) * BASE_FEE_PER_SIG_LAMPORTS;
  const priorityFeeLamports = BigInt(vp.tx.computeBudget.priorityFeeLamports);
  const totalEstimatedLamports =
    multisigRentLamports + creationFeeLamports + baseFeeLamports + priorityFeeLamports;

  if (totalEstimatedLamports > maxLamports) {
    return fail(
      "FEE_CAP_EXCEEDED",
      `Total estimated creation cost ${totalEstimatedLamports.toString()} lamports ` +
        `(rent=${multisigRentLamports} + creationFee=${creationFeeLamports} + baseFee=${baseFeeLamports} + priorityFee=${priorityFeeLamports}) ` +
        `exceeds cap ${expected.maxLamports} lamports`,
      messageHash,
    );
  }

  return {
    ok: true,
    messageHash,
    wireSha256,
    size: vp.tx.size,
    feePayer: vp.tx.feePayer,
    createKey,
    multisig: derivedMultisig,
    vault0,
    treasury: accounts.treasury!,
    recentBlockhash: vtx.message.recentBlockhash,
    threshold: a.threshold,
    timeLockSec: a.timeLock,
    configAuthority: a.configAuthority === SYSTEM_PROGRAM_ID ? null : a.configAuthority,
    rentCollector: a.rentCollector,
    members: a.members.map((m) => ({ key: m.key, mask: m.mask })),
    computeBudget: vp.tx.computeBudget,
    computeBudgetCount,
    creationFeeLamports: creationFeeLamports.toString(),
    multisigRentLamports: multisigRentLamports.toString(),
    baseFeeLamports: baseFeeLamports.toString(),
    priorityFeeLamports: priorityFeeLamports.toString(),
    totalEstimatedLamports: totalEstimatedLamports.toString(),
    totalEstimatedSol: formatLamportsToSol(totalEstimatedLamports.toString()),
    checked: vp.tx,
  };
}

/**
 * Full async verification: runs `inspectAndVerifyCreateRequest`, then confirms the transaction's
 * recent blockhash is valid on BOTH independent RPC endpoints.
 */
export async function verifyCreateTransactionWithBlockhash(
  txB64: string,
  expected: ExpectedCreateAction,
  checkBlockhash: (blockhash: string) => Promise<BlockhashValidityCheck>,
): Promise<CreateVerificationResult> {
  const syncRes = inspectAndVerifyCreateRequest(txB64, expected);
  if (!syncRes.ok) return syncRes;

  let bhCheck: BlockhashValidityCheck;
  try {
    bhCheck = await checkBlockhash(syncRes.recentBlockhash);
  } catch (e) {
    return {
      ok: false,
      code: "BLOCKHASH_CHECK_FAILED",
      reason: `Could not verify recent blockhash ${syncRes.recentBlockhash} on both endpoints: ${e instanceof Error ? e.message : String(e)}`,
      messageHash: syncRes.messageHash,
      wireSha256: syncRes.wireSha256,
      size: syncRes.size,
    };
  }
  if (!bhCheck.valid) {
    return {
      ok: false,
      code: "BLOCKHASH_NOT_VALID_ON_BOTH_ENDPOINTS",
      reason: `Blockhash ${syncRes.recentBlockhash} not confirmed valid on both endpoints (primary=${bhCheck.primaryValid}, secondary=${bhCheck.secondaryValid})`,
      messageHash: syncRes.messageHash,
      wireSha256: syncRes.wireSha256,
      size: syncRes.size,
    };
  }
  return { ...syncRes, blockhashConfirmedOnBoth: true };
}

export type CreateWalletBehavior =
  | {
      readonly kind: "dry-refuse";
      readonly publicKey: Address;
      readonly checkBlockhash?: (blockhash: string) => Promise<BlockhashValidityCheck>;
    }
  | {
      readonly kind: "live-guarded";
      readonly signer: Keypair;
      readonly checkBlockhash: (blockhash: string) => Promise<BlockhashValidityCheck>;
      readonly beforeSign?: (verified: CreateVerificationPass) => Promise<void> | void;
      readonly afterSign?: (verified: CreateVerificationPass, signature: string) => Promise<void> | void;
    };

export interface GuardedCreateWalletHandle {
  readonly address: Address;
  readonly name: string;
  readonly requests: RecordedCreateWalletRequest[];
  setExpected(expected: ExpectedCreateAction | null): void;
  handleSignRequest(txB64: string): Promise<{ signedB64: string; signature: string }>;
}

/** Pure Node controller for the create guarded wallet (usable in Playwright and offline tests). */
export function createGuardedCreateWalletController(
  behavior: CreateWalletBehavior,
  name: string,
): GuardedCreateWalletHandle {
  const address = behavior.kind === "live-guarded" ? behavior.signer.publicKey.toBase58() : behavior.publicKey;
  const requests: RecordedCreateWalletRequest[] = [];
  let expected: ExpectedCreateAction | null = null;

  async function handleSignRequest(txB64: string): Promise<{ signedB64: string; signature: string }> {
    const at = new Date().toISOString();
    if (!expected) {
      const refusal: CreateVerificationRefusal = {
        ok: false,
        code: "NO_PLANNED_ACTION",
        reason: "Wallet received an unexpected signTransaction request with no planned creation armed",
        messageHash: null,
        wireSha256: sha256Hex(Buffer.from(txB64, "base64")),
        size: Buffer.from(txB64, "base64").length,
      };
      requests.push({ at, signer: address, verification: refusal, signed: false, refusedReason: refusal.reason });
      throw new CreateWalletGuardError(refusal.code, refusal.reason, refusal);
    }

    if (expected.creator !== address) {
      const refusal: CreateVerificationRefusal = {
        ok: false,
        code: "WRONG_WALLET_IDENTITY",
        reason: `Active wallet ${address} does not match expected creator ${expected.creator}`,
        messageHash: null,
        wireSha256: sha256Hex(Buffer.from(txB64, "base64")),
        size: Buffer.from(txB64, "base64").length,
      };
      requests.push({ at, signer: address, verification: refusal, signed: false, refusedReason: refusal.reason });
      throw new CreateWalletGuardError(refusal.code, refusal.reason, refusal);
    }

    const verification = behavior.checkBlockhash
      ? await verifyCreateTransactionWithBlockhash(txB64, expected, behavior.checkBlockhash)
      : inspectAndVerifyCreateRequest(txB64, expected);

    if (!verification.ok) {
      requests.push({
        at,
        signer: address,
        verification,
        signed: false,
        refusedReason: `${verification.code}: ${verification.reason}`,
      });
      throw new CreateWalletGuardError(verification.code, verification.reason, verification);
    }

    if (behavior.kind === "dry-refuse") {
      const reason = "Dry-run create wallet verified the transaction and refused to sign as configured";
      requests.push({
        at,
        signer: address,
        verification,
        signed: false,
        refusedReason: `DRY_RUN_REFUSE_SIGN: ${reason}`,
      });
      throw new CreateWalletGuardError("DRY_RUN_REFUSE_SIGN", reason, verification);
    }

    // Live guarded signing: write journal BEFORE signing, preserve createKey signature, verify Ed25519.
    if (behavior.beforeSign) {
      await behavior.beforeSign(verification);
    }

    const tx = VersionedTransaction.deserialize(verification.checked.bytes);
    const beforeMsg = tx.message.serialize();
    const createSigBefore = Uint8Array.from(tx.signatures[1]!);
    tx.sign([behavior.signer]);
    const signedBytes = tx.serialize();
    const afterTx = VersionedTransaction.deserialize(signedBytes);
    const afterMsg = afterTx.message.serialize();
    if (beforeMsg.length !== afterMsg.length || beforeMsg.some((b, i) => b !== afterMsg[i])) {
      throw new CreateWalletGuardError(
        "SIGNED_MESSAGE_CHANGED",
        "Signed message bytes differed from verified bytes",
        verification,
      );
    }
    const createSigAfter = afterTx.signatures[1];
    if (
      !createSigAfter ||
      createSigAfter.length !== createSigBefore.length ||
      createSigAfter.some((b, i) => b !== createSigBefore[i])
    ) {
      throw new CreateWalletGuardError(
        "CREATE_KEY_SIGNATURE_ALTERED",
        "Create key signature in slot 1 was altered during signing",
        verification,
      );
    }
    const sig0 = afterTx.signatures[0];
    if (!sig0 || !verifyEd25519Sig(address, afterMsg, sig0)) {
      throw new CreateWalletGuardError(
        "INVALID_CREATOR_SIGNATURE",
        "Creator signature in slot 0 failed Ed25519 verification after signing",
        verification,
      );
    }
    const signature = encodeBase58(sig0);
    const signedB64 = Buffer.from(signedBytes).toString("base64");

    if (behavior.afterSign) {
      await behavior.afterSign(verification, signature);
    }

    requests.push({
      at,
      signer: address,
      verification,
      signed: true,
      signature,
    });

    return { signedB64, signature };
  }

  return {
    address,
    name,
    requests,
    setExpected(next: ExpectedCreateAction | null) {
      expected = next;
    },
    handleSignRequest,
  };
}

/** Registers the guarded create Wallet-Standard wallet inside a Playwright page (keys stay in Node). */
export async function attachCreateWalletToPage(
  page: Page,
  controller: GuardedCreateWalletHandle,
  options: { autoConnect?: boolean } = {},
): Promise<void> {
  const autoConnect = options.autoConnect ?? true;
  const bridgeName = "__osqCreateSignTx";

  await page.exposeFunction(bridgeName, async (txB64: string): Promise<string> => {
    const res = await controller.handleSignRequest(txB64);
    return res.signedB64;
  });

  await page.addInitScript(
    ({
      addr,
      walletName,
      auto,
      fnName,
    }: {
      addr: string;
      walletName: string;
      auto: boolean;
      fnName: string;
    }) => {
      const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
      const decode58 = (s: string): Uint8Array => {
        let n = 0n;
        for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
        const out = new Uint8Array(32);
        for (let i = 31; i >= 0; i--) {
          out[i] = Number(n & 0xffn);
          n >>= 8n;
        }
        return out;
      };
      const toB64 = (bytes: Uint8Array): string => {
        let s = "";
        for (const b of bytes) s += String.fromCharCode(b);
        return btoa(s);
      };
      const fromB64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

      const account = {
        address: addr,
        publicKey: decode58(addr),
        chains: ["solana:mainnet", "solana:devnet"],
        features: ["solana:signTransaction"],
        label: walletName,
      };
      let connected = false;
      const listeners = new Set<(payload: unknown) => void>();

      const wallet = {
        version: "1.0.0",
        name: walletName,
        icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHBhdGggZD0iTTggMSAxNC4yIDE0LjYgOCAxMSAxLjggMTQuNloiLz48L3N2Zz4=",
        chains: ["solana:mainnet", "solana:devnet"],
        get accounts() {
          return connected ? [account] : [];
        },
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              connected = true;
              for (const listener of listeners) listener({ accounts: [account] });
              return { accounts: [account] };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              connected = false;
              for (const listener of listeners) listener({ accounts: [] });
            },
          },
          "standard:events": {
            version: "1.0.0",
            on: (_event: string, listener: (payload: unknown) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
              const hostSign = (window as unknown as Record<string, (b64: string) => Promise<string>>)[fnName]!;
              const results: { signedTransaction: Uint8Array }[] = [];
              for (const { transaction } of inputs) {
                const signedB64 = await hostSign(toB64(transaction));
                results.push({ signedTransaction: fromB64(signedB64) });
              }
              return results;
            },
          },
        },
      };

      const register = ({ register: add }: { register: (w: unknown) => void }) => add(wallet);
      try {
        window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
      } catch {
        // Listener may attach after init script runs.
      }
      window.addEventListener("wallet-standard:app-ready", (event) => register((event as CustomEvent).detail));
      if (auto) window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(walletName));
    },
    { addr: controller.address, walletName: controller.name, auto: autoConnect, fnName: bridgeName },
  );
}
