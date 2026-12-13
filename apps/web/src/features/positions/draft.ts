/** A link can ask for a whole position only. A venue, side, owner, account or amount
 * changing between the displayed row, two-provider reads and wallet invalidates the review. */
import type { PerpPosition } from "@opensquadron/contracts";
import type { DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { compare } from "@opensquadron/risk";
import { unsupportedTerms } from "../hedge/perpDraft.ts";
import type { RowView } from "./model.ts";

export function matchesFullClose(args: DraftPerpOrderInput, vault: string, position: PerpPosition) {
  return args.op === "close" && !unsupportedTerms(args) && position.owner === vault &&
    (position.venue === "jupiter" || position.venue === "phoenix") &&
    (args.venue === undefined || args.venue === position.venue) &&
    position.side === args.side && position.symbol === args.symbol &&
    compare(position.notionalUsd, args.notionalUsd) === 0 &&
    (args.collateralUsd === undefined || compare(position.collateralUsd, args.collateralUsd) === 0);
}

type CloseMatch = { row: RowView; reason: null } | { row: null; reason: string };
export function findFullClose(args: DraftPerpOrderInput, vault: string | undefined, rows: RowView[] | undefined): CloseMatch {
  const stop = (reason: string): CloseMatch => ({ row: null, reason });
  const unsupported = unsupportedTerms(args);
  if (unsupported) return stop(unsupported);
  if (!vault || !rows) return stop("Checking vault ownership and available positions…");
  const matches = rows.filter(r => matchesFullClose(args, vault, r.position));
  if (matches.length > 1) return stop("Several positions match this order. Request a link with a specific venue.");
  const row = matches[0];
  if (!row) return stop("No full position matches the requested vault, venue, side and amounts. Partial closes are unavailable here.");
  if (!row.canClose || row.phase !== "open" || row.reviewIndex) {
    return stop("This position cannot be closed now. Check venue status and pending proposals below.");
  }
  if (!row.markExact) return stop("The price or position reading expired. Refresh positions before review.");
  return { row, reason: null };
}
