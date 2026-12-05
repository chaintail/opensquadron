/**
 * `SquadsBuilders` (packages/squads) and the argument schemas of the compile route.
 * PLAN section 4.2, "squads builders", and section 4.3, `POST /v1/compile`.
 *
 * A compile request is `{ kind, args }` where `kind` names one builder method and `args` is that
 * method's single argument. The route answers `PreparedTx[]` (one element except for a buffered
 * `createProposal`).
 */
import { z } from "zod";
import { AddressSchema, U64Schema } from "./base.ts";
import type { Address, U64 } from "./base.ts";
import type { PriorityFeeOptions } from "./rpc.ts";
import { ConfigActionSchema, MemberSchema } from "./squads.ts";
import type { ConfigAction, Member, PreparedTx } from "./squads.ts";
import { InnerPlanSchema, OuterPreludeSchema } from "./venues.ts";
import type { InnerPlan, OuterPrelude } from "./venues.ts";

// ---- types ----

export interface CreateSquadronArgs {
  creator: Address;
  members: Member[];
  threshold: number;
  timeLockSec: number;
  rentCollector: "vault0" | Address | null;
}
export interface CreateProposalArgs {
  multisig: Address;
  creator: Address;
  rentPayer?: Address;
  plan: InnerPlan;
  alsoApprove: boolean;
}
export interface CreateConfigProposalArgs {
  multisig: Address;
  creator: Address;
  actions: ConfigAction[];
  alsoApprove: boolean;
}
export interface VoteArgs {
  multisig: Address;
  index: U64;
  member: Address;
  vote: "approve" | "reject" | "cancel";
  andExecute?: boolean;
}
export interface ExecuteArgs {
  multisig: Address;
  index: U64;
  member: Address;
  prelude?: OuterPrelude;
}
export interface CloseArgs {
  multisig: Address;
  index: U64;
  payer: Address;
}

/** v1.4. Optional fee bounds applied across Squads write builders. */
export interface WriteBuilderOptions {
  /** Priority fee floor and ceiling in micro-lamports per compute unit. */
  priorityFee?: PriorityFeeOptions;
  /** Maximum total priority fee in lamports. */
  maxPriorityFeeLamports?: bigint;
}

export interface SquadsBuilders {
  createSquadron(a: CreateSquadronArgs): Promise<PreparedTx>;
  createProposal(a: CreateProposalArgs): Promise<PreparedTx[]>; // 1 inline, n with a buffer
  createConfigProposal(a: CreateConfigProposalArgs): Promise<PreparedTx>;
  vote(a: VoteArgs): Promise<PreparedTx>; // andExecute only when timeLockSec == 0
  execute(a: ExecuteArgs): Promise<PreparedTx>;
  close(a: CloseArgs): Promise<PreparedTx>;
}

export type CompileKind = keyof SquadsBuilders;
export type CompileRequest = { [K in CompileKind]: { kind: K; args: Parameters<SquadsBuilders[K]>[0] } }[CompileKind];

// ---- runtime constants ----

export const COMPILE_KINDS = [
  "createSquadron",
  "createProposal",
  "createConfigProposal",
  "vote",
  "execute",
  "close",
] as const satisfies readonly CompileKind[];

// ---- schemas ----

export const CreateSquadronArgsSchema = z.object({
  creator: AddressSchema,
  members: z.array(MemberSchema).min(1),
  threshold: z.int().min(1).max(65535),
  timeLockSec: z.int().min(0).max(4294967295),
  rentCollector: z.union([z.literal("vault0"), AddressSchema]).nullable(),
});
export const CreateProposalArgsSchema = z.object({
  multisig: AddressSchema,
  creator: AddressSchema,
  rentPayer: AddressSchema.optional(),
  plan: InnerPlanSchema,
  alsoApprove: z.boolean(),
});
export const CreateConfigProposalArgsSchema = z.object({
  multisig: AddressSchema,
  creator: AddressSchema,
  actions: z.array(ConfigActionSchema).min(1),
  alsoApprove: z.boolean(),
});
export const VoteArgsSchema = z.object({
  multisig: AddressSchema,
  index: U64Schema,
  member: AddressSchema,
  vote: z.enum(["approve", "reject", "cancel"]),
  andExecute: z.boolean().optional(),
});
export const ExecuteArgsSchema = z.object({
  multisig: AddressSchema,
  index: U64Schema,
  member: AddressSchema,
  prelude: OuterPreludeSchema.optional(),
});
export const CloseArgsSchema = z.object({ multisig: AddressSchema, index: U64Schema, payer: AddressSchema });

export const CompileRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("createSquadron"), args: CreateSquadronArgsSchema }),
  z.object({ kind: z.literal("createProposal"), args: CreateProposalArgsSchema }),
  z.object({ kind: z.literal("createConfigProposal"), args: CreateConfigProposalArgsSchema }),
  z.object({ kind: z.literal("vote"), args: VoteArgsSchema }),
  z.object({ kind: z.literal("execute"), args: ExecuteArgsSchema }),
  z.object({ kind: z.literal("close"), args: CloseArgsSchema }),
]);
