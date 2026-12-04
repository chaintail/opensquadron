/**
 * The agent run behind a proposal.
 *
 * `useAgentRun` has the shape the agentic contracts give the data hook of the same name
 * (`AgenticDataHooks["useAgentRun"]`). apps/web/src/data/api does not carry that hook yet, so
 * the panel reads through a reader mounted in `AgentRunReaderContext` and takes its first look at
 * `DetailPanelInput.run`. When the hook lands in data/api, this file becomes one re-export.
 * Until a reader is mounted, a panel for an agent proposal has no run to show and stays absent.
 */
import { createContext, createElement, useContext } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { Address } from "@opensquadron/contracts";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";

export interface AgentRunParams {
  multisig: Address;
  runId: string;
}
export type AgentRunReader = (params: AgentRunParams, context: { signal: AbortSignal }) => Promise<AgentRunRecord>;

const AgentRunReaderContext = createContext<AgentRunReader | null>(null);

/** Mounts the reader of agent runs for everything below it. */
export function AgentRunReaderProvider({ reader, children }: { reader: AgentRunReader; children: ReactNode }) {
  return createElement(AgentRunReaderContext.Provider, { value: reader }, children);
}

/** True when a reader is mounted, so a run can be read at all. */
export function useHasRunReader(): boolean {
  return useContext(AgentRunReaderContext) !== null;
}

export function useAgentRun(params: AgentRunParams, options: { enabled?: boolean } = {}): UseQueryResult<AgentRunRecord, Error> {
  const reader = useContext(AgentRunReaderContext);
  return useQuery({
    queryKey: ["opensquadron", "agentic", "useAgentRun", params.multisig, params.runId],
    queryFn: ({ signal }) => {
      if (!reader) throw new Error("No reader of agent runs is mounted");
      return reader(params, { signal });
    },
    // A run record is append-only: once read it never changes.
    staleTime: Infinity,
    retry: 1,
    enabled: reader !== null && options.enabled !== false,
  });
}
