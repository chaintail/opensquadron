import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { useSettings } from "../../app/SettingsProvider.tsx";
import { previousAgents, readRoles, roleScope, withAgentKeys } from "./agentAuthority.ts";

/** A member account is public. Hosted agent registration is separate from the on-chain permission bits. */
export function useAgentRoles(multisig: string, snapshot?: SquadronSnapshot) {
  const { settings } = useSettings();
  const scope = useMemo(() => roleScope(settings, multisig), [settings, multisig]);
  const valid = snapshot?.multisig === multisig;
  const query = useQuery({
    queryKey: ["member-roles", scope.network, scope.origin, multisig],
    enabled: valid && !!scope.origin,
    queryFn: ({ signal }) => readRoles(scope, signal),
    retry: false, refetchInterval: 45_000, gcTime: 0, staleTime: 0,
  });
  const status = !scope.origin ? "standalone" : query.isError ? "unavailable" : query.data?.state ?? "checking";
  const known = useMemo(() => [...new Set([
    ...previousAgents(scope), ...(query.data?.keys ?? []),
    ...(valid ? snapshot?.members.filter(m => m.kind === "agent").map(m => m.key) ?? [] : []),
  ])], [scope, query.data, snapshot, valid]);
  const members = useMemo(() => valid && snapshot ? withAgentKeys(snapshot, known) : undefined, [valid, snapshot, known]);
  return { snapshot: members, status, known, retry: () => void query.refetch(), refreshing: query.isFetching };
}
