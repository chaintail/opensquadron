import { useEffect, useState } from "react";
import { Button } from "@opensquadron/ui-web";
import { useSettings } from "../../app/SettingsProvider.tsx";
import { AGENT_GRANT, ROLE_UNAVAILABLE } from "../../data/live/agentAuthority.ts";
import type { useAgentRoles } from "../../data/live/useAgentRoles.ts";

type Roles = ReturnType<typeof useAgentRoles>;

/**
 * The optional directory describes an agent's key. It cannot authorize a grant.
 * If it goes offline the person can still verify the exact recipients themselves.
 * A key already identified as an agent can never be manually cleared here.
 */
export function useGrantReview(roles: Roles, keys: readonly string[], wallet: string | null) {
  const { settings } = useSettings();
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const grant = JSON.stringify([settings.network, settings.serverUrl, roles.snapshot?.multisig, wallet, keys, roles.status]);
  useEffect(() => { setConfirmed(null); }, [grant]);
  const problem = !keys.length ? null
    : keys.some(key => roles.known.includes(key)) ? AGENT_GRANT
    : roles.status === "checking" ? "Checking registered agent access…"
    : roles.status === "unavailable" && confirmed !== grant ? ROLE_UNAVAILABLE : null;
  const controls = problem === ROLE_UNAVAILABLE ? <>
    <Button small disabled={roles.refreshing} onClick={roles.retry}>Retry</Button>
    <Button small disabled={roles.refreshing} onClick={() => setConfirmed(grant)}>
      I verified who controls {keys.length === 1 ? "this key" : "these keys"}
    </Button>
  </> : null;
  return { problem, controls };
}
