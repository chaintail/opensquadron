import type { Address } from "@opensquadron/contracts";
import { authorityKeys, grantProblem } from "../../data/live/agentAuthority.ts";
import type { SheetAction, SigningRead } from "./engine.ts";
import { isApprovalOrExecute } from "./model.ts";

export const AGENT_ACCESS_BLOCK = "OpenSquadron limits agents to proposing. A voting member can reject or cancel this proposal.";
export const REVIEW_ACCESS = "Access details changed or couldn’t be verified. Review the proposal again.";
export const UNREADABLE_ACCESS = "Couldn’t verify the exact permissions in these settings. Check the proposal again.";

/** No projection, name, creator or proposed destination can supply a grant. Only
 * the stored typed actions of an approval or execution can do so. */
export function grantKeys(action: SheetAction, read: SigningRead | null): Address[] | null {
  if (!read || read.txKind !== "config" || !isApprovalOrExecute(action)) return [];
  const actions = read.configActions;
  if (!actions?.length || actions.length !== read.actions.length) return null;
  return [...new Set(authorityKeys(actions))];
}

export function permissionsFor(read: SigningRead, key: Address): string {
  const permissions = new Set<string>();
  for (const change of read.configActions ?? []) {
    if (change.op === "addMember" && change.newMember.key === key) {
      if (change.newMember.vote) permissions.add("Vote");
      if (change.newMember.execute) permissions.add("Execute");
    }
    if (change.op === "addSpendingLimit" && change.members.includes(key)) permissions.add("Spend directly");
  }
  return [...permissions].join(" · ");
}

/** A local restriction on a human review. The UI can withhold consent or add
 * keys to deny. It cannot grant a chain permission or replace the device read. */
export type GrantReview = (read: SigningRead) => { known: readonly Address[]; reviewed: boolean } | null;
export function accessProblem(action: SheetAction, read: SigningRead, review?: GrantReview): string | null {
  const keys = grantKeys(action, read);
  if (!keys) return UNREADABLE_ACCESS;
  if (!keys.length) return null;
  try {
    const evidence = review?.(read);
    if (!evidence) return REVIEW_ACCESS;
    if (grantProblem(read.configActions!, evidence.known)) return AGENT_ACCESS_BLOCK;
    return evidence.reviewed === true ? null : REVIEW_ACCESS;
  } catch { return REVIEW_ACCESS; }
}
