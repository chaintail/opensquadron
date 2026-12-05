/**
 * Folder-discovered Express router for `/v1/squadrons/:multisig/policy` and `/v1/squadrons/:multisig/agent*`.
 *
 * Construction starts no timers and makes no outbound requests. When `AGENT_KEY_SECRET` is absent the
 * router mounts cleanly with read routes active and key-backed mutations returning 503.
 */
import type { Router } from "express";
import { createLlmProvider, llmConfigFromEnv } from "@opensquadron/agent/server";
import { SolanaRpc } from "@opensquadron/solana";
import type { CoreServices } from "../../core/index.ts";
import { AGENT_KEY_SECRET_ENV, AgentKeyService } from "../../agent-host/keys/index.ts";
import {
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
  createAgentHost,
  createConfiguredPerpsVenues,
  createConfiguredSwapPlanner,
} from "../../agent-host/runner/index.ts";
import { createConfiguredCoinGecko } from "../market/index.ts";
import { createAgentRouter } from "./router.ts";

export { createAgentRouter } from "./router.ts";
export type { AgentRouterOptions } from "./router.ts";
export {
  AgentPolicyApprovalSchema,
  AgentStateViewSchema,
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
  PolicyApprovalResponse,
  PolicySignatureSubmission,
} from "../../agent-host/runner/index.ts";

function parseDailyPolicyWriteMax(env: NodeJS.ProcessEnv): number {
  const raw = env.AGENT_POLICY_WRITES_PER_DAY_MAX;
  if (raw === undefined || raw === "") return DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING) {
    throw new Error("Invalid agent route configuration: AGENT_POLICY_WRITES_PER_DAY_MAX");
  }
  return value;
}

export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env): Router {
  const secondary = env.READ_RPC_SECONDARY?.trim()
    || (new URL(core.config.rpcUrl).hostname === "api.mainnet-beta.solana.com"
      ? "https://solana-rpc.publicnode.com"
      : "https://api.mainnet-beta.solana.com");
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], {
    timeoutMs: core.config.rpcTimeoutMs,
    retries: 0,
    batchSize: 1,
  });
  const secondaryRpc = new SolanaRpc([secondary], {
    timeoutMs: core.config.rpcTimeoutMs,
    retries: 0,
    batchSize: 1,
  });
  const keys = env[AGENT_KEY_SECRET_ENV]?.trim() ? AgentKeyService.fromEnv(env) : null;
  const coingecko = createConfiguredCoinGecko(core, env);
  const swap = createConfiguredSwapPlanner(env);
  const venues = createConfiguredPerpsVenues();
  const llm = createLlmProvider(llmConfigFromEnv(env));
  const maxPolicyWritesPerMemberPerDay = parseDailyPolicyWriteMax(env);
  const host = createAgentHost(core, {
    rpc,
    secondaryRpc,
    keys,
    maxPolicyWritesPerMemberPerDay,
    ...(coingecko ? { coingecko } : {}),
    ...(swap ? { swap } : {}),
    venues,
    llm,
  });
  return createAgentRouter(core, host, { env });
}
