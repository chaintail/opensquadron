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

export {
  AGENT_NOT_OFFERED_CODE,
  AGENT_NOT_OFFERED_MESSAGE,
  AGENT_NOT_OFFERED_STATUS,
  DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS,
  DEFAULT_PAUSE_RESERVED_RPC_BUDGET,
  DEFAULT_RUN_NOW_RATE_MAX,
  DEFAULT_RUN_NOW_SESSION_RATE_MAX,
  DEFAULT_RUN_NOW_SQUADRON_RATE_MAX,
  createAgentRouter,
} from "./router.ts";
export type { AgentRouterOptions } from "./router.ts";
export {
  AgentPolicyApprovalSchema,
  AgentPolicySummarySchema,
  AgentStateViewSchema,
  BRIEFING_ID_PATTERN,
  BriefingListQuerySchema,
  BriefingListResponseSchema,
  BriefingResponseSchema,
  DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW,
  DEFAULT_AGENT_HOST_RPC_WINDOW_MS,
  DEFAULT_AUDIT_DEADLINE_MS,
  DEFAULT_BRIEFING_INTERVAL_MS,
  DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW,
  DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_MEMBER_PER_DAY,
  DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_SESSION_PER_DAY,
  DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_SQUADRON_PER_DAY,
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  DEFAULT_MAX_POLICY_WRITES_PER_SESSION_PER_DAY,
  DEFAULT_MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY,
  MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
  MAX_POLICY_WRITES_PER_SESSION_PER_DAY_CEILING,
  MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY_CEILING,
  PendingPolicyApprovalSchema,
  PendingPolicyStateResponseSchema,
  PendingPolicyUnverifiedSchema,
  PolicyApprovalReadySchema,
  PolicyApprovalResponseSchema,
  PolicyApprovalWaitingSchema,
  PolicyCoSignatureSchema,
  PolicyCoSignaturesSchema,
  PolicySignatureSubmissionSchema,
} from "../../agent-host/runner/index.ts";
export type {
  AgentPolicyApproval,
  AgentPolicySummary,
  AgentStateView,
  BriefingListQuery,
  BriefingListResponse,
  BriefingResponse,
  PendingPolicyApproval,
  PendingPolicyStateResponse,
  PolicyApprovalResponse,
  PolicySignatureSubmission,
} from "../../agent-host/runner/index.ts";

export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = core.env ?? process.env): Router {
  return createAgentRouter(core, core.agentHost ?? null, { env });
}
