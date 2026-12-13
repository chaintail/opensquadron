import { useLayoutEffect, useMemo } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { useSettings } from "../../app/SettingsProvider.tsx";
import { previousAgents } from "../../data/live/agentAuthority.ts";
import { useAgentRoles } from "../../data/live/useAgentRoles.ts";
import { useGrantReview } from "../members-change/GrantReview.tsx";
import { AGENT_ACCESS_BLOCK, grantKeys, permissionsFor, UNREADABLE_ACCESS } from "./authority.ts";
import type { SheetAction, SigningRead } from "./engine.ts";

/** The optional directory is for the review screen. Only a verified permission
 * change enables it. Don't start a lookup to reject, revoke or recover a receipt. */
export function useAuthorityReview(multisig: string, action: SheetAction, read: SigningRead | null,
  snapshot: SquadronSnapshot | undefined, wallet: string | null, reviewing: boolean) {
  const { settings } = useSettings();
  const keys = grantKeys(action, read);
  const relevant = keys?.length && read?.multisig === multisig && snapshot?.multisig === multisig ? snapshot : undefined;
  const roles = useAgentRoles(multisig, reviewing ? relevant : undefined);

  // Keep an observed restriction through a view refresh, including while the
  // wallet is open. No permission or approval is inferred from the view.
  const network = settings.network;
  const seen = useMemo(() => new Set<string>(), [network, multisig]);
  const known = [...new Set([...seen, ...roles.known, ...previousAgents({ network, multisig }),
    ...(relevant?.members.filter(member => member.kind === "agent").map(member => member.key) ?? [])])];
  useLayoutEffect(() => { for (const key of known) seen.add(key); });
  const manual = useGrantReview({ ...roles, snapshot: relevant, known }, keys ?? [], wallet);
  if (!read || keys?.length === 0) return null;
  const rows = (keys ?? []).map(key => ({ key, permissions: permissionsFor(read, key), agent: known.includes(key) }));
  const problem = !keys || !relevant ? UNREADABLE_ACCESS
    : rows.some(row => row.agent) ? AGENT_ACCESS_BLOCK
    : roles.refreshing ? "Checking registered agent access…" : manual.problem;
  return {
    rows, known, problem, controls: relevant && !roles.refreshing ? manual.controls : null,
    stamp: JSON.stringify([roles.status, problem, rows]),
  };
}
export type AuthorityReview = NonNullable<ReturnType<typeof useAuthorityReview>>;
