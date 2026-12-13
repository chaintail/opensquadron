import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import { checkPolicy } from "@opensquadron/policy";
import { useSettings } from "../../app/SettingsProvider.tsx";
import { fixtureReader } from "./client.ts";
import { serverClient } from "./serverClient.ts";
import { readState, voter } from "./protocol.ts";
import { knownPolicy, rememberActive } from "./active.ts";
import { membership } from "./authorize.ts";
import type { Grant } from "./authorize.ts";

export const policyKey = (multisig: Address) => ["opensquadron", "policy", multisig] as const;
let nextScope = 0;

/** Keep URLs, credentials and private run data out of shared cache keys. */
export function useService() {
  const { settings, pair } = useSettings();
  const service = useMemo(() => ({ host: serverClient(settings.serverUrl), scope: ++nextScope }),
    [settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary]);
  return { ...service, configured: !!settings.serverUrl, pair, network: settings.network };
}

export type Service = ReturnType<typeof useService>;

/** Active policy lookup for trade review. A failed lookup is never a missing policy. */
export function usePolicy(multisig: Address): UseQueryResult<Policy | null, Error> {
  const service = useService();
  const source = fixtureReader() ?? service.host;
  return useQuery({
    queryKey: [...policyKey(multisig), "active", service.scope],
    queryFn: ({ signal }) => source.read(multisig, signal), retry: false, staleTime: 0, gcTime: 0,
  });
}

export function usePolicyState(service: Service, multisig: Address, snapshot: SquadronSnapshot | undefined) {
  const key = [...policyKey(multisig), "status", service.scope, snapshot ? membership(snapshot) : null] as const;
  const query = useQuery({
    queryKey: key,
    enabled: !!snapshot,
    queryFn: async ({ signal }) => {
      const state = await readState(service.host, multisig, snapshot!, signal);
      rememberActive(multisig, service.network, state.active);
      return state;
    },
    retry: false, staleTime: 0, gcTime: 0, refetchInterval: 30_000,
  });
  return { ...query, key };
}

export function useRunHash(service: Service, multisig: Address, runId: string | undefined, grant: Grant | undefined) {
  const member = useMemo(() => ++nextScope, [grant?.fetcher]);
  return useQuery({
    queryKey: ["opensquadron", "last-policy-run", service.scope, multisig, member, runId],
    enabled: !!grant && !!runId, retry: false, gcTime: 0, staleTime: 0,
    queryFn: ({ signal }) => service.host.runHash(multisig, runId!, grant!.fetcher, signal),
  });
}

export type Verdict = "pending" | "ok" | "refused";

export function useVerified(multisig: Address, policy: Policy | null | undefined, snapshot: SquadronSnapshot | undefined): Verdict {
  const { settings: { network } } = useSettings();
  const [state, setState] = useState<{ network: string; policy: Policy; multisig: string; snapshot: SquadronSnapshot; verdict: Verdict }>();
  useEffect(() => {
    if (!policy || !snapshot) return undefined;
    let alive = true;
    const accept = (ok: boolean) => {
      if (!alive) return;
      if (ok) {
        try { rememberActive(multisig, network, policy); } catch { ok = false; }
      }
      setState({ network, policy, multisig, snapshot, verdict: ok ? "ok" : "refused" });
    };
    void checkPolicy(policy, { multisig, snapshot }).then(
      (r) => accept(r.ok && snapshot.multisig === multisig && voter(snapshot, policy.signedBy)),
      () => accept(false),
    );
    return () => { alive = false; };
  }, [network, multisig, policy, snapshot]);
  if (!policy) return policy === null && knownPolicy(multisig, network) ? "refused" : "ok";
  return state && state.network === network && state.policy === policy && state.multisig === multisig && state.snapshot === snapshot ? state.verdict : "pending";
}
