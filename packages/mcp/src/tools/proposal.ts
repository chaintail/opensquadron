import type { DecodedAction, ProposalView } from "@opensquadron/contracts";
import { describe } from "@opensquadron/decode";
import { displayAction, isSupportingAction, paymentSummary, paymentUnit } from "./payments.ts";

/** The list contract has a single title. Keep individual amounts in the analysis. */
export function proposalTitle(actions: readonly DecodedAction[], kind: ProposalView["kind"]): string {
  const summary = paymentSummary(actions);
  if (summary?.heading) {
    const amounts = summary.total ? summary.total.amount + " " + summary.total.unit + " total"
      : summary.transfers.map(a => a.amount + " " + paymentUnit(a.asset)).join(", ");
    return [summary.heading, amounts, ...summary.notes].join(" · ");
  }
  const main = actions.filter(a => !isSupportingAction(a));
  const first = main[0] ?? actions[0];
  if (!first) return kind === "batch" ? "Batch proposal" : "Proposal not decoded";
  if (first.kind === "transfer") {
    // Supply the verified unit even if the decoded transfer did not include a symbol.
    const asset = { ...first.asset, symbol: paymentUnit(first.asset) };
    return describe({ ...first, asset }).title;
  }
  const title = describe(displayAction(first)).title;
  return main.length > 1 ? title + " and " + (main.length - 1) + (main.length === 2 ? " other action" : " other actions") : title;
}
