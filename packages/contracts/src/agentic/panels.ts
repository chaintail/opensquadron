/**
 * Input of the `why` detail panel on S10: the core `DetailPanelInput` with the agent run that made the
 * proposal (PLAN section 4.2 "detail panels"; core leaves `run` open until these contracts exist).
 */
import { DetailPanelInputSchema } from "../core/index.ts";
import type { DetailPanelInput } from "../core/index.ts";
import { AgentRunRecordSchema } from "./run.ts";
import type { AgentRunRecord } from "./run.ts";

export type WhyPanelInput = DetailPanelInput<AgentRunRecord>;
export const WhyPanelInputSchema = DetailPanelInputSchema.extend({ run: AgentRunRecordSchema.optional() });
