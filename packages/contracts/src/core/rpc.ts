/**
 * `Rpc`: the minimal RPC interface `packages/solana` implements (PLAN section 4.2, closing paragraph):
 * account reads, `readVerified`, program-account queries, blockhash, simulate, send and signature status.
 * Lamports are U64 strings; slots and block heights fit a JavaScript number.
 */
import { z } from "zod";
import { AddressSchema, Base64Schema, SigSchema, SlotSchema, U64Schema, VerifiedReadSchema, readingOf } from "./base.ts";
import type { Address, Reading, Sig, U64, VerifiedRead } from "./base.ts";
import { AssetRefSchema } from "./decode.ts";
import type { SimulationCheck } from "./squads.ts";

// ---- types ----

export type Commitment = "processed" | "confirmed" | "finalized";
export interface AccountInfo {
  address: Address;
  owner: Address;
  lamports: U64;
  executable: boolean;
  dataB64: string;
  slot: number;
}
/** A `getProgramAccounts` filter: a byte comparison at an offset, or an exact data size. */
export type ProgramAccountFilter = { memcmp: { offset: number; bytesB58: string } } | { dataSize: number };
export interface ReadOptions {
  commitment?: Commitment;
  minContextSlot?: number;
}
export interface SimulateOptions {
  sigVerify: boolean;
  replaceRecentBlockhash: boolean;
  /** Accounts whose post-simulation state is returned, in order. */
  accounts?: Address[];
  commitment?: Commitment;
}
export interface SimulationResult {
  /** The RPC error object as compact JSON, or null when the simulation succeeded. */
  err: string | null;
  logs: string[];
  unitsConsumed?: number;
  /** Post-simulation state of `SimulateOptions.accounts`, in the same order. */
  accounts?: (AccountInfo | null)[];
  slot: number;
}
export interface SendOptions {
  skipPreflight?: boolean;
  maxRetries?: number;
  minContextSlot?: number;
}
export interface SignatureStatus {
  signature: Sig;
  slot: number;
  confirmationStatus: Commitment | null;
  /** The transaction error as compact JSON, or null. */
  err: string | null;
}
export interface Blockhash {
  blockhash: string;
  lastValidBlockHeight: number;
  slot: number;
}

export interface Rpc {
  /** The endpoint this client reads from first. */
  readonly endpoint: string;
  getAccount(address: Address, o?: ReadOptions): Promise<AccountInfo | null>;
  /** Accounts in request order; null where an account does not exist. */
  getAccounts(addresses: Address[], o?: ReadOptions): Promise<(AccountInfo | null)[]>;
  /** The same accounts read from two independent endpoints and compared byte for byte. */
  readVerified(addresses: Address[], o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }>;
  getProgramAccounts(programId: Address, filters: ProgramAccountFilter[], o?: ReadOptions): Promise<AccountInfo[]>;
  getLatestBlockhash(o?: ReadOptions): Promise<Blockhash>;
  simulate(txB64: string, o: SimulateOptions): Promise<SimulationResult>;
  send(txB64: string, o?: SendOptions): Promise<Sig>;
  getSignatureStatuses(signatures: Sig[]): Promise<(SignatureStatus | null)[]>;
  /** v1.4. Confirmed or finalized signature history for an address, verified across two independent endpoints. */
  getSignaturesForAddressVerified?(address: Address, o?: SignatureHistoryOptions): Promise<VerifiedSignatureHistory>;
  /** v1.4. One confirmed or finalized transaction, verified across two independent endpoints. */
  getTransactionVerified?(signature: Sig, o?: TransactionReadOptions): Promise<VerifiedTransactionRead>;
}

// ---- schemas (the data shapes only; `Rpc` itself is behaviour) ----

export const CommitmentSchema = z.enum(["processed", "confirmed", "finalized"]);
export const AccountInfoSchema = z.object({
  address: AddressSchema,
  owner: AddressSchema,
  lamports: U64Schema,
  executable: z.boolean(),
  dataB64: Base64Schema,
  slot: SlotSchema,
});
export const SimulationResultSchema = z.object({
  err: z.string().nullable(),
  logs: z.array(z.string()),
  unitsConsumed: z.int().nonnegative().optional(),
  accounts: z.array(AccountInfoSchema.nullable()).optional(),
  slot: SlotSchema,
});
export const SignatureStatusSchema = z.object({
  signature: SigSchema,
  slot: SlotSchema,
  confirmationStatus: CommitmentSchema.nullable(),
  err: z.string().nullable(),
});
export const ReadVerifiedResultSchema = z.object({
  accounts: z.array(AccountInfoSchema.nullable()),
  read: VerifiedReadSchema,
});

// ---- v1.1: helpers beyond the minimal `Rpc` (balances, ATA, lookup tables, diffs, confirmation, priority fee) ----

/** SPL Token and Token-2022 program ids; an associated token address is derived for one of them. */
export const TOKEN_PROGRAM_ID: Address = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID: Address = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const TOKEN_PROGRAM_IDS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] as const;

/** One token account read from chain. `amount` is the raw amount as a decimal integer string. */
export interface TokenBalance {
  account: Address;
  mint: Address;
  owner: Address;
  tokenProgram: Address;
  amount: Reading<U64>;
}

/** An address lookup table, decoded. Decode it only after a verified read when it is used for signing. */
export interface LookupTable {
  address: Address;
  /** Null once the authority is removed (the table is frozen). */
  authority: Address | null;
  /** u64 max while the table is active. */
  deactivationSlot: U64;
  lastExtendedSlot: number;
  lastExtendedSlotStartIndex: number;
  addresses: Address[];
}

/** One balance change between the observed pre-state and the simulated post-state (`SimulationCheck.diffs` item). */
export type BalanceDiff = SimulationCheck["diffs"][number];

export interface SimulationWithDiffs {
  simulation: SimulationResult;
  /** Empty when the simulation failed. */
  diffs: BalanceDiff[];
}

export interface ConfirmOptions {
  commitment?: Commitment;
  /** Stop with an expiry once the block height passes this and the signature is still unknown. */
  lastValidBlockHeight?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

/** v1.4. Floor and ceiling priority-fee bounds in micro-lamports per compute unit (wire JSON form). */
export interface PriorityFeeBounds {
  floorMicroLamports?: U64;
  ceilingMicroLamports?: U64;
}

/**
 * v1.4. Floor and ceiling priority-fee bounds in micro-lamports per compute unit.
 * Accepts exact `U64` strings or `bigint`; defaults are 10,000 and 50,000 micro-lamports/CU.
 */
export interface PriorityFeeOptions {
  floorMicroLamports?: U64 | bigint;
  ceilingMicroLamports?: U64 | bigint;
}

/** v1.4. Context carried by `TransactionExpiredError`. */
export interface TransactionExpiredDetails {
  signature: Sig;
  lastValidBlockHeight: number;
  blockHeight: number;
  endpoint: string;
}

/**
 * v1.4. Thrown when a sent transaction passes `lastValidBlockHeight` without landing on chain
 * (after re-checking signature history on the same endpoint). Callers must rebuild with a fresh
 * blockhash rather than resending the expired transaction bytes.
 */
export class TransactionExpiredError extends Error {
  readonly code = "TX_EXPIRED" as const;
  readonly safeToRebuild = true as const;
  readonly resendAllowed = false as const;
  readonly action = "rebuild_with_fresh_blockhash" as const;
  readonly signature: Sig;
  readonly lastValidBlockHeight: number;
  readonly blockHeight: number;
  readonly endpoint: string;

  constructor(details: TransactionExpiredDetails) {
    super("Transaction blockhash expired, safe to rebuild with a fresh blockhash (never resend blindly)");
    this.name = "TransactionExpiredError";
    this.signature = details.signature;
    this.lastValidBlockHeight = details.lastValidBlockHeight;
    this.blockHeight = details.blockHeight;
    this.endpoint = details.endpoint;
  }
}

/** v1.4. Type guard for `TransactionExpiredError`. */
export function isTransactionExpiredError(error: unknown): error is TransactionExpiredError {
  return error instanceof TransactionExpiredError;
}

/** v1.4. Classification of one signature-status poll against the desired commitment and blockhash expiry. */
export type ConfirmationClassification =
  | { state: "confirmed"; status: SignatureStatus }
  | { state: "failed"; status: SignatureStatus; err: string }
  | {
      state: "expired";
      safeToRebuild: true;
      resendAllowed: false;
      reason: "expired, safe to rebuild";
      signature: Sig;
      lastValidBlockHeight: number;
      blockHeight: number;
    }
  | { state: "pending"; landed: boolean };

/** v1.4. One signature history entry returned by `getSignaturesForAddressVerified`. */
export interface SignatureHistoryEntry {
  signature: Sig;
  slot: number;
  /** The transaction error as compact JSON, or null when the transaction succeeded. */
  err: string | null;
}

/** v1.4. Options for verified address signature history reads. */
export interface SignatureHistoryOptions {
  commitment?: "confirmed" | "finalized";
  limit?: number;
  minContextSlot?: number;
}

/** v1.4. One compiled instruction in a JSON-encoded Solana transaction. */
export interface RpcCompiledInstruction {
  programIdIndex: number;
  accounts: number[];
  data: string;
}

/** v1.4. Read-only transaction shape returned by `getTransactionVerified` (`encoding: "json"`, version 0). */
export interface RpcTransaction {
  slot: number;
  blockTime?: number | null;
  meta: {
    err: string | null;
    loadedAddresses?: { writable?: Address[]; readonly?: Address[] };
    innerInstructions?: { index: number; instructions: RpcCompiledInstruction[] }[];
  } | null;
  transaction: {
    signatures: Sig[];
    message: {
      accountKeys: Address[];
      instructions: RpcCompiledInstruction[];
    };
  };
}

/** v1.4. Options for verified transaction reads. */
export interface TransactionReadOptions {
  commitment?: "confirmed" | "finalized";
}

/** v1.4. Address signature history read from two independent endpoints and compared. Empty on mismatch. */
export interface VerifiedSignatureHistory {
  signatures: SignatureHistoryEntry[];
  read: { match: boolean; endpoints: [string, string] };
}

/** v1.4. Transaction read from two independent endpoints and compared. Null on absence or mismatch. */
export interface VerifiedTransactionRead {
  transaction: RpcTransaction | null;
  read: { match: boolean; endpoints: [string, string] };
}

/** The Clock sysvar as one endpoint states it. */
export interface Clock {
  slot: number;
  epoch: number;
  /** Seconds since the Unix epoch, as the runtime's Clock sysvar states it. */
  unixTimestamp: number;
}

/** The Clock read from both endpoints under the clock rule (`packages/solana/src/clock.ts`). */
export interface ClockRead {
  /** The earlier of the two clocks, or null when the two readings do not satisfy the clock rule. */
  clock: Clock | null;
  read: { match: boolean; endpoints: [string, string]; slots: [number, number] };
}

/** `associatedTokenAddress(owner, mint, tokenProgram)`; the token program defaults to `TOKEN_PROGRAM_ID`. */
export type AssociatedTokenAddress = (owner: Address, mint: Address, tokenProgram?: Address) => Address;

/**
 * Helpers an RPC client offers beyond `Rpc`. Readings carry the endpoint they came from. Confirmation
 * only polls: it never rebroadcasts or re-signs.
 */
export interface RpcHelpers {
  getSolBalance(owner: Address, o?: ReadOptions): Promise<Reading<U64>>;
  /** Every Token and Token-2022 account the owner holds. */
  getTokenBalances(owner: Address, o?: ReadOptions): Promise<TokenBalance[]>;
  getLookupTable(address: Address, o?: ReadOptions): Promise<LookupTable | null>;
  /** Simulates and returns lamport and token balance changes of `o.accounts`, in that order. */
  simulateWithDiffs(txB64: string, o: SimulateOptions & { accounts: Address[] }): Promise<SimulationWithDiffs>;
  /** Nearest-rank percentile of recent priority fees, in micro-lamports per compute unit, clamped to `[floor, ceiling]`. */
  getPriorityFee(writableAccounts?: Address[], percentile?: number, options?: PriorityFeeOptions): Promise<Reading<U64>>;
  confirm(signature: Sig, o?: ConfirmOptions): Promise<SignatureStatus>;
  sendAndConfirm(txB64: string, o: SendOptions & ConfirmOptions & { lastValidBlockHeight: number }): Promise<SignatureStatus>;
  /** The Clock from both endpoints; a gap past the clock rule gives `clock: null` (CR-RPC-5). */
  readClock(o?: ReadOptions): Promise<ClockRead>;
  /** v1.4. Confirmed or finalized signature history for an address, verified across two independent endpoints. */
  getSignaturesForAddressVerified(address: Address, o?: SignatureHistoryOptions): Promise<VerifiedSignatureHistory>;
  /** v1.4. One confirmed or finalized transaction, verified across two independent endpoints. */
  getTransactionVerified(signature: Sig, o?: TransactionReadOptions): Promise<VerifiedTransactionRead>;
}

/** An RPC client with the helpers. */
export interface RpcClient extends Omit<Rpc, "getSignaturesForAddressVerified" | "getTransactionVerified">, RpcHelpers {}

export const ReadingU64Schema = readingOf(U64Schema);
export const TokenBalanceSchema = z.object({
  account: AddressSchema,
  mint: AddressSchema,
  owner: AddressSchema,
  tokenProgram: AddressSchema,
  amount: ReadingU64Schema,
});
export const LookupTableSchema = z.object({
  address: AddressSchema,
  authority: AddressSchema.nullable(),
  deactivationSlot: U64Schema,
  lastExtendedSlot: SlotSchema,
  lastExtendedSlotStartIndex: z.int().min(0).max(255),
  addresses: z.array(AddressSchema).max(256),
});
export const BalanceDiffSchema = z.object({ account: AddressSchema, asset: AssetRefSchema, before: U64Schema, after: U64Schema });
export const ClockSchema = z.object({ slot: SlotSchema, epoch: z.int().nonnegative(), unixTimestamp: z.int() });
export const ClockReadSchema = z.object({
  clock: ClockSchema.nullable(),
  read: z.object({ match: z.boolean(), endpoints: z.tuple([z.string(), z.string()]), slots: z.tuple([SlotSchema, SlotSchema]) }),
});
export const SimulationWithDiffsSchema = z.object({
  simulation: SimulationResultSchema,
  diffs: z.array(BalanceDiffSchema),
});

// ---- v1.4 schemas (priority fee bounds, expiry classification, verified history) ----

export const PriorityFeeBoundsSchema = z.object({
  floorMicroLamports: U64Schema.optional(),
  ceilingMicroLamports: U64Schema.optional(),
});
export const TransactionExpiredDetailsSchema = z.object({
  signature: SigSchema,
  lastValidBlockHeight: SlotSchema,
  blockHeight: SlotSchema,
  endpoint: z.string(),
});
export const ConfirmationClassificationSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("confirmed"), status: SignatureStatusSchema }),
  z.object({ state: z.literal("failed"), status: SignatureStatusSchema, err: z.string() }),
  z.object({
    state: z.literal("expired"),
    safeToRebuild: z.literal(true),
    resendAllowed: z.literal(false),
    reason: z.literal("expired, safe to rebuild"),
    signature: SigSchema,
    lastValidBlockHeight: SlotSchema,
    blockHeight: SlotSchema,
  }),
  z.object({ state: z.literal("pending"), landed: z.boolean() }),
]);
export const SignatureHistoryEntrySchema = z.object({
  signature: SigSchema,
  slot: SlotSchema,
  err: z.string().nullable(),
});
export const SignatureHistoryOptionsSchema = z.object({
  commitment: z.enum(["confirmed", "finalized"]).optional(),
  limit: z.int().min(1).max(1000).optional(),
  minContextSlot: SlotSchema.optional(),
});
export const RpcCompiledInstructionSchema = z.object({
  programIdIndex: z.int().nonnegative(),
  accounts: z.array(z.int().nonnegative()),
  data: z.string(),
});
export const RpcTransactionSchema = z.object({
  slot: SlotSchema,
  blockTime: z.int().nullable().optional(),
  meta: z.object({
    err: z.string().nullable(),
    loadedAddresses: z.object({
      writable: z.array(AddressSchema).optional(),
      readonly: z.array(AddressSchema).optional(),
    }).optional(),
    innerInstructions: z.array(z.object({
      index: z.int().nonnegative(),
      instructions: z.array(RpcCompiledInstructionSchema),
    })).optional(),
  }).nullable(),
  transaction: z.object({
    signatures: z.array(SigSchema),
    message: z.object({
      accountKeys: z.array(AddressSchema),
      instructions: z.array(RpcCompiledInstructionSchema),
    }),
  }),
});
export const TransactionReadOptionsSchema = z.object({
  commitment: z.enum(["confirmed", "finalized"]).optional(),
});
export const VerifiedSignatureHistorySchema = z.object({
  signatures: z.array(SignatureHistoryEntrySchema),
  read: z.object({ match: z.boolean(), endpoints: z.tuple([z.string(), z.string()]) }),
});
export const VerifiedTransactionReadSchema = z.object({
  transaction: RpcTransactionSchema.nullable(),
  read: z.object({ match: z.boolean(), endpoints: z.tuple([z.string(), z.string()]) }),
});
