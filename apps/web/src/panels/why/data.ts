/** Explicitly injected local data only. Live member records never enter a query cache. */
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

const readerKeys = new WeakMap<AgentRunReader, number>();
let nextReader = 1;
function keyOf(reader: AgentRunReader | null): number {
  if (!reader) return 0;
  if (!readerKeys.has(reader)) readerKeys.set(reader, nextReader++);
  return readerKeys.get(reader)!;
}

export function useHasRunReader(): boolean {
  return useContext(AgentRunReaderContext) !== null;
}

export function useAgentRun(params: AgentRunParams, options: { enabled?: boolean } = {}): UseQueryResult<AgentRunRecord, Error> {
  const reader = useContext(AgentRunReaderContext);
  return useQuery({
    queryKey: ["opensquadron", "agentic", "useAgentRun", keyOf(reader), params.multisig, params.runId],
    queryFn: ({ signal }) => {
      if (!reader) throw new Error("No reader of agent runs is mounted");
      return reader(params, { signal });
    },
    // A run record is append-only: once read it never changes.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    enabled: reader !== null && options.enabled !== false,
  });
}
