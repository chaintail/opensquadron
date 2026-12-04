/**
 * `usePolicy` and `useAgentReads`: the hooks S23 reads through until the data layer has them
 * (`AGENTIC_DATA_HOOKS` names `usePolicy`; see `client.ts`). Same shape as the data hooks: a
 * TanStack query result, so the screen reads `isPending`, `isError` and `data` the same way.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import { checkPolicy } from "@opensquadron/policy";
import { policyClient } from "./client.ts";
import type { AgentReads } from "./client.ts";

export const policyKey = (multisig: Address) => ["opensquadron", "policy", multisig] as const;
export const agentReadsKey = (multisig: Address) => ["opensquadron", "policy-agent", multisig] as const;

export function usePolicy(multisig: Address): UseQueryResult<Policy | null, Error> {
  return useQuery({ queryKey: policyKey(multisig), queryFn: () => policyClient.read(multisig) });
}

export function useAgentReads(multisig: Address): UseQueryResult<AgentReads | null, Error> {
  return useQuery({ queryKey: agentReadsKey(multisig), queryFn: () => policyClient.agentReads(multisig) });
}

export type Verdict = "pending" | "ok" | "refused";

/**
 * Checks a read policy before it is shown as in force: its hash matches its body and a human member
 * of this squadron signed it. A server cannot put a policy on screen that no member signed.
 */
export function useVerified(multisig: Address, policy: Policy | null | undefined, snapshot: SquadronSnapshot | undefined): Verdict {
  const [state, setState] = useState<{ policy: Policy; verdict: Verdict } | null>(null);
  useEffect(() => {
    if (!policy || !snapshot) return undefined;
    let alive = true;
    void checkPolicy(policy, { multisig, snapshot }).then(
      (r) => alive && setState({ policy, verdict: r.ok ? "ok" : "refused" }),
      () => alive && setState({ policy, verdict: "refused" }),
    );
    return () => {
      alive = false;
    };
  }, [multisig, policy, snapshot]);
  if (!policy) return "ok";
  return state && state.policy === policy ? state.verdict : "pending";
}
