/**
 * Data-hook names of the agentic screens (S22 to S24, the `why` panel), the same convention as the core
 * `DATA_HOOKS`: web wraps each in a React hook with a fixture and a live provider; Android uses the name
 * without `use` as a repository method. Result: a schema name, `[]` for a list, `?` for nullable.
 */
import type { Address } from "../core/index.ts";
import type { AgentView } from "./agent.ts";
import type { Policy } from "./policy.ts";
import type { AgentRunRecord } from "./run.ts";

type M = { multisig: Address };

export interface AgenticDataHooks {
  usePolicy: { params: M; result: Policy | null };
  useAgent: { params: M; result: AgentView | null };
  useAgentRuns: { params: M & { limit?: number; before?: string }; result: AgentRunRecord[] };
  useAgentRun: { params: M & { runId: string }; result: AgentRunRecord };
}
export type AgenticDataHookName = keyof AgenticDataHooks;

export const AGENTIC_DATA_HOOKS = {
  usePolicy: { result: "Policy?", cut: 3 },
  useAgent: { result: "AgentView?", cut: 3 },
  useAgentRuns: { result: "AgentRunRecord[]", cut: 3 },
  useAgentRun: { result: "AgentRunRecord", cut: 3 },
} as const satisfies Record<AgenticDataHookName, { result: string; cut: 3 }>;
