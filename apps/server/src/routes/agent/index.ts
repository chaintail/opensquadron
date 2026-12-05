/**
 * Folder-discovered Express router for `/v1/squadrons/:multisig/policy` and `/v1/squadrons/:multisig/agent*`.
 *
 * Uses the single process-wide `AgentHost` created by `core/agent.ts` and passed via `core.agentHost`.
 * Construction starts no timers and makes no outbound requests. When no agent key is configured,
 * reads work and key-backed mutations answer with the existing typed 503 `AGENT_UNAVAILABLE` state.
 */
import type { Router } from "express";
import type { CoreServices } from "../../core/index.ts";
import { createAgentRouter } from "./router.ts";

export { createAgentRouter } from "./router.ts";
export type { AgentRouterOptions } from "./router.ts";
export {
  AgentPolicyApprovalSchema,
  AgentStateViewSchema,
  BRIEFING_ID_PATTERN,
  BriefingListQuerySchema,
  BriefingListResponseSchema,
  BriefingResponseSchema,
  DEFAULT_BRIEFING_INTERVAL_MS,
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
  PolicyApprovalReadySchema,
  PolicyApprovalResponseSchema,
  PolicyApprovalWaitingSchema,
  PolicySignatureSubmissionSchema,
} from "../../agent-host/runner/index.ts";
export type {
  AgentPolicyApproval,
  AgentStateView,
  BriefingListQuery,
  BriefingListResponse,
  BriefingResponse,
  PolicyApprovalResponse,
  PolicySignatureSubmission,
} from "../../agent-host/runner/index.ts";

export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = core.env ?? process.env): Router {
  return createAgentRouter(core, core.agentHost ?? null, { env });
}
