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
  /** Nearest-rank percentile of recent priority fees, in micro-lamports per compute unit. */
  getPriorityFee(writableAccounts?: Address[], percentile?: number): Promise<Reading<U64>>;
  confirm(signature: Sig, o?: ConfirmOptions): Promise<SignatureStatus>;
  sendAndConfirm(txB64: string, o: SendOptions & ConfirmOptions & { lastValidBlockHeight: number }): Promise<SignatureStatus>;
  /** The Clock from both endpoints; a gap past the clock rule gives `clock: null` (CR-RPC-5). */
  readClock(o?: ReadOptions): Promise<ClockRead>;
}

/** An RPC client with the helpers. */
export interface RpcClient extends Rpc, RpcHelpers {}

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
