/**
 * Squads read models, config actions and the transaction a wallet is asked to sign.
 * PLAN section 4.2, "squads" and "what a wallet is asked to sign".
 */
import { z } from "zod";
import { AddressSchema, Base64Schema, SlotSchema, U64Schema, UnixMsSchema, VerifiedReadSchema } from "./base.ts";
import type { Address, U64, UnixMs, VerifiedRead } from "./base.ts";
import { AssetMintSchema, AssetRefSchema, DecodedActionSchema, RiskFlagSchema } from "./decode.ts";
import type { AssetRef, DecodedAction, RiskFlag } from "./decode.ts";

// ---- types ----

export interface Member {
  key: Address;
  initiate: boolean;
  vote: boolean;
  execute: boolean;
  label?: string;
  kind: "human" | "agent";
}
export type SpendingLimitPeriod = "oneTime" | "day" | "week" | "month";
export interface SpendingLimitView {
  address: Address;
  vaultIndex: number;
  mint: Address | "SOL";
  amount: U64;
  remaining: U64;
  period: SpendingLimitPeriod;
  members: Address[]; // members are independent of the multisig's members
  destinations: Address[];
}
export interface SquadronSnapshot {
  multisig: Address;
  createKey: Address;
  configAuthority: Address | null;
  threshold: number;
  timeLockSec: number;
  transactionIndex: U64;
  staleTransactionIndex: U64;
  rentCollector: Address | null;
  members: Member[];
  vaults: { index: number; address: Address; name?: string }[];
  spendingLimits: SpendingLimitView[];
  slot: number;
}
export type ProposalStatus = "draft" | "active" | "approved" | "rejected" | "executed" | "cancelled";
export type SimReason =
  | "locked"
  | "notFilledYet"
  | "staleOracle"
  | "venueRefusesFill"
  | "priceBandPassed"
  | "insufficientFunds"
  | "programError";
export interface SimulationCheck {
  scope: "innerAsVault" | "execute";
  verdict: "confirmed" | "unconfirmed" | "contradicted";
  reason?: SimReason;
  error?: string;
  unitsConsumed?: number;
  diffs: { account: Address; asset: AssetRef; before: U64; after: U64 }[];
}
export interface ProposalView {
  multisig: Address;
  index: U64;
  kind: "vault" | "config" | "batch";
  status: ProposalStatus;
  stale: boolean;
  statusAt: UnixMs;
  executableAt?: UnixMs;
  threshold: number;
  rejectCutoff: number;
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  creator: Address;
  vaultIndex?: number;
  memo?: string;
  actions: DecodedAction[];
  flags: RiskFlag[];
  simulation?: SimulationCheck;
  executeCheck?: SimulationCheck;
  read: VerifiedRead;
  pdas: { transaction: Address; proposal: Address };
  innerMessageB64?: string;
}

/** The permission set Squads stores for a member (mask bits Initiate 1, Vote 2, Execute 4). */
export type MemberPermissions = Pick<Member, "key" | "initiate" | "vote" | "execute">;

/** A mirror of the seven Squads v4 config actions. `op` uses the same names as `DecodedAction` of kind `config`. */
export type ConfigAction =
  | { op: "addMember"; newMember: MemberPermissions }
  | { op: "removeMember"; oldMember: Address }
  | { op: "changeThreshold"; newThreshold: number }
  | { op: "setTimeLock"; newTimeLock: number }
  | {
      op: "addSpendingLimit";
      createKey: Address;
      vaultIndex: number;
      mint: Address | "SOL";
      amount: U64;
      period: SpendingLimitPeriod;
      members: Address[];
      destinations: Address[];
    }
  | { op: "removeSpendingLimit"; spendingLimit: Address }
  | { op: "setRentCollector"; newRentCollector: Address | null };

export type PreparedTxPurpose =
  | "squadron.create"
  | "proposal.create"
  | "proposal.vote"
  | "proposal.execute"
  | "buffer.step"
  | "accounts.close";
export interface PreparedTx {
  txB64: string; // unsigned, or partially signed by a create key
  purpose: PreparedTxPurpose;
  multisig: Address;
  transactionIndex?: U64;
  feePayer: Address;
  requiredSigners: Address[];
  squadsInstructions: string[]; // snake_case names the verifier must find, in order
  preludePrograms: Address[]; // permissionless programs allowed before execute
  computeUnitLimit: number;
  heapBytes?: number;
  lastValidBlockHeight: number;
  sequence?: { step: number; of: number };
}

// ---- runtime constants ----

export const PROPOSAL_STATUSES = ["draft", "active", "approved", "rejected", "executed", "cancelled"] as const satisfies readonly ProposalStatus[];
export const SIM_REASONS = [
  "locked",
  "notFilledYet",
  "staleOracle",
  "venueRefusesFill",
  "priceBandPassed",
  "insufficientFunds",
  "programError",
] as const satisfies readonly SimReason[];
export const SPENDING_LIMIT_PERIODS = ["oneTime", "day", "week", "month"] as const satisfies readonly SpendingLimitPeriod[];
export const PREPARED_TX_PURPOSES = [
  "squadron.create",
  "proposal.create",
  "proposal.vote",
  "proposal.execute",
  "buffer.step",
  "accounts.close",
] as const satisfies readonly PreparedTxPurpose[];

// ---- schemas ----

const Count = z.int().nonnegative();

export const MemberSchema = z.object({
  key: AddressSchema,
  initiate: z.boolean(),
  vote: z.boolean(),
  execute: z.boolean(),
  label: z.string().optional(),
  kind: z.enum(["human", "agent"]),
});
export const SpendingLimitPeriodSchema = z.enum(SPENDING_LIMIT_PERIODS);
export const SpendingLimitViewSchema = z.object({
  address: AddressSchema,
  vaultIndex: z.int().min(0).max(255),
  mint: AssetMintSchema,
  amount: U64Schema,
  remaining: U64Schema,
  period: SpendingLimitPeriodSchema,
  members: z.array(AddressSchema),
  destinations: z.array(AddressSchema),
});
export const SquadronSnapshotSchema = z.object({
  multisig: AddressSchema,
  createKey: AddressSchema,
  configAuthority: AddressSchema.nullable(),
  threshold: z.int().min(1).max(65535),
  timeLockSec: Count,
  transactionIndex: U64Schema,
  staleTransactionIndex: U64Schema,
  rentCollector: AddressSchema.nullable(),
  members: z.array(MemberSchema),
  vaults: z.array(z.object({ index: z.int().min(0).max(255), address: AddressSchema, name: z.string().optional() })),
  spendingLimits: z.array(SpendingLimitViewSchema),
  slot: SlotSchema,
});
export const ProposalStatusSchema = z.enum(PROPOSAL_STATUSES);
export const SimReasonSchema = z.enum(SIM_REASONS);
export const SimulationCheckSchema = z.object({
  scope: z.enum(["innerAsVault", "execute"]),
  verdict: z.enum(["confirmed", "unconfirmed", "contradicted"]),
  reason: SimReasonSchema.optional(),
  error: z.string().optional(),
  unitsConsumed: Count.optional(),
  diffs: z.array(z.object({ account: AddressSchema, asset: AssetRefSchema, before: U64Schema, after: U64Schema })),
});
export const ProposalViewSchema = z.object({
  multisig: AddressSchema,
  index: U64Schema,
  kind: z.enum(["vault", "config", "batch"]),
  status: ProposalStatusSchema,
  stale: z.boolean(),
  statusAt: UnixMsSchema,
  executableAt: UnixMsSchema.optional(),
  threshold: z.int().min(1).max(65535),
  rejectCutoff: z.int().min(1).max(65535),
  approved: z.array(AddressSchema),
  rejected: z.array(AddressSchema),
  cancelled: z.array(AddressSchema),
  creator: AddressSchema,
  vaultIndex: z.int().min(0).max(255).optional(),
  memo: z.string().optional(),
  actions: z.array(DecodedActionSchema),
  flags: z.array(RiskFlagSchema),
  simulation: SimulationCheckSchema.optional(),
  executeCheck: SimulationCheckSchema.optional(),
  read: VerifiedReadSchema,
  pdas: z.object({ transaction: AddressSchema, proposal: AddressSchema }),
  innerMessageB64: Base64Schema.optional(),
});

export const MemberPermissionsSchema = MemberSchema.pick({ key: true, initiate: true, vote: true, execute: true });
export const ConfigActionSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("addMember"), newMember: MemberPermissionsSchema }),
  z.object({ op: z.literal("removeMember"), oldMember: AddressSchema }),
  z.object({ op: z.literal("changeThreshold"), newThreshold: z.int().min(1).max(65535) }),
  z.object({ op: z.literal("setTimeLock"), newTimeLock: z.int().min(0).max(4294967295) }),
  z.object({
    op: z.literal("addSpendingLimit"),
    createKey: AddressSchema,
    vaultIndex: z.int().min(0).max(255),
    mint: AssetMintSchema,
    amount: U64Schema,
    period: SpendingLimitPeriodSchema,
    members: z.array(AddressSchema),
    destinations: z.array(AddressSchema),
  }),
  z.object({ op: z.literal("removeSpendingLimit"), spendingLimit: AddressSchema }),
  z.object({ op: z.literal("setRentCollector"), newRentCollector: AddressSchema.nullable() }),
]);

export const PreparedTxPurposeSchema = z.enum(PREPARED_TX_PURPOSES);
export const PreparedTxSchema = z.object({
  txB64: Base64Schema,
  purpose: PreparedTxPurposeSchema,
  multisig: AddressSchema,
  transactionIndex: U64Schema.optional(),
  feePayer: AddressSchema,
  requiredSigners: z.array(AddressSchema),
  squadsInstructions: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)),
  preludePrograms: z.array(AddressSchema),
  computeUnitLimit: z.int().min(0).max(1400000),
  heapBytes: z.int().min(0).max(262144).optional(),
  lastValidBlockHeight: Count,
  sequence: z.object({ step: z.int().min(1), of: z.int().min(1) }).optional(),
});
