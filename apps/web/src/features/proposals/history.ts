import type { ProposalView } from "@opensquadron/contracts";
import type { Tab } from "./model.ts";

/** Open-decision coverage can be complete even with old records left to load.
 * The Open tab also includes drafts and blocked changes outside that subset. */
export function partialTab(tab: Tab, more: boolean, checkedOpen: boolean, earlier: boolean) {
  return earlier || (more && (tab !== "needs" || !checkedOpen));
}

export function countLabel(n: number, partial: boolean) {
  return partial ? (n > 0 ? `${n}+` : "…") : String(n);
}

/** An exact reader remains independent of pagination. A contradictory retained
 * row can stop a stale action but never grant a permission or supply its bytes. */
export function changedDecision(row: ProposalView | undefined, detail: ProposalView) {
  if (!row || row.multisig !== detail.multisig || row.index !== detail.index) return false;
  return row.kind !== detail.kind || row.status !== detail.status || row.statusAt !== detail.statusAt ||
    row.stale !== detail.stale || row.threshold !== detail.threshold || row.rejectCutoff !== detail.rejectCutoff ||
    row.executableAt !== detail.executableAt || row.read.match !== detail.read.match ||
    JSON.stringify([row.approved, row.rejected, row.cancelled]) !==
      JSON.stringify([detail.approved, detail.rejected, detail.cancelled]);
}
