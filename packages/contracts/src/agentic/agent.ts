/**
 * The agent member and the bodies of the agent and policy routes (PLAN section 4.3, S22 to S24).
 *
 * The server holds the agent key; the key can only ever hold Initiate. Adding it to a squadron is a
 * config proposal the members draft, sign and approve themselves from `AgentCreated.addMember`.
 */
import { z } from "zod";
import { AddressSchema, ConfigActionSchema, U64Schema, UnixMsSchema } from "../core/index.ts";
import type { Address, ConfigAction, U64, UnixMs } from "../core/index.ts";
import { LlmProviderIdSchema, RUN_ID_PATTERN } from "./run.ts";
import type { LlmProviderId } from "./run.ts";

// ---- types ----

export type AgentDuty = "watch" | "audit" | "briefing";
/** `notMember`: the key exists but the chain does not list it as a member of the squadron yet. */
export type AgentState = "active" | "paused" | "notMember";
export type AgentMode = "rule" | "model";

/** `GET /v1/squadrons/:multisig/agent`; the S22 agent card. The permission itself is read from chain by the app. */
export interface AgentView {
  multisig: Address;
  key: Address;
  label: string;
  state: AgentState;
  duties: AgentDuty[];
  mode: AgentMode;
  provider: LlmProviderId;
  model?: string;
  lastRunId?: string;
  lastRunAt?: UnixMs;
  proposalsCreated: number;
  /** Lamports the agent key holds for proposal rent and fees. */
  rentLamports: U64;
  createdAt: UnixMs;
}
/** `POST /v1/squadrons/:multisig/agent` */
export interface AgentCreateRequest {
  label?: string;
  duties?: AgentDuty[];
}
export interface AgentCreated {
  agent: AgentView;
  /** The config action to propose: `addMember` with Initiate only. The app verifies it before drafting. */
  addMember: ConfigAction;
}
/** `PATCH /v1/squadrons/:multisig/agent`. `runNow` starts one run with trigger `runNow`. */
export interface AgentPatch {
  paused?: boolean;
  duties?: AgentDuty[];
  runNow?: boolean;
}

// ---- runtime constants ----

export const AGENT_DUTIES = ["watch", "audit", "briefing"] as const satisfies readonly AgentDuty[];
export const AGENT_STATES = ["active", "paused", "notMember"] as const satisfies readonly AgentState[];
export const AGENT_MODES = ["rule", "model"] as const satisfies readonly AgentMode[];

// ---- schemas ----

export const AgentDutySchema = z.enum(AGENT_DUTIES);
export const AgentStateSchema = z.enum(AGENT_STATES);
export const AgentModeSchema = z.enum(AGENT_MODES);
export const AgentViewSchema = z.object({
  multisig: AddressSchema,
  key: AddressSchema,
  label: z.string().min(1).max(64),
  state: AgentStateSchema,
  duties: z.array(AgentDutySchema),
  mode: AgentModeSchema,
  provider: LlmProviderIdSchema,
  model: z.string().min(1).optional(),
  lastRunId: z.string().regex(new RegExp(RUN_ID_PATTERN)).optional(),
  lastRunAt: UnixMsSchema.optional(),
  proposalsCreated: z.int().nonnegative(),
  rentLamports: U64Schema,
  createdAt: UnixMsSchema,
});
export const AgentCreateRequestSchema = z.strictObject({
  label: z.string().min(1).max(64).optional(),
  duties: z.array(AgentDutySchema).optional(),
});
export const AgentCreatedSchema = z.object({ agent: AgentViewSchema, addMember: ConfigActionSchema });
export const AgentPatchSchema = z.strictObject({
  paused: z.boolean().optional(),
  duties: z.array(AgentDutySchema).optional(),
  runNow: z.boolean().optional(),
});
