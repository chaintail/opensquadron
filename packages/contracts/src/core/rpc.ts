/**
 * `Rpc`: the minimal RPC interface `packages/solana` implements (PLAN section 4.2, closing paragraph):
 * account reads, `readVerified`, program-account queries, blockhash, simulate, send and signature status.
 * Lamports are U64 strings; slots and block heights fit a JavaScript number.
 */
import { z } from "zod";
import { AddressSchema, Base64Schema, SigSchema, SlotSchema, U64Schema, VerifiedReadSchema } from "./base.ts";
import type { Address, Sig, U64, VerifiedRead } from "./base.ts";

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
