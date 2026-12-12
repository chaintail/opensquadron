/** A draft is a suggestion in the URL. It supplies no account, quote or wallet evidence. */
import type { HedgeRequest, PerpMarket, PerpQuote } from "@opensquadron/contracts";
import type { DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { compare, multiply, planHedge } from "@opensquadron/risk";
import { readDraft } from "../mcp/draft.ts";
import { leverageCeiling, LIMITS, sameRequest, stepCollateral } from "./plan.ts";

export interface PerpSuggestion {
  args: DraftPerpOrderInput;
  expiresAt: number;
}

export function perpSuggestion(hash: string, multisig: string, op: "open" | "close", now: number): PerpSuggestion | null {
  const draft = readDraft(hash, multisig, now);
  if (draft?.request.tool !== "draft_perp_order" || draft.request.args.op !== op) return null;
  return { args: draft.request.args, expiresAt: draft.expiresAt };
}

/** Check the live URL even if the router hasn't seen a history change. Also applies to a
 * hand-built proposal if someone pastes a draft while the wallet is open. */
export function currentSuggestion(location: Pick<Location, "pathname" | "hash" | "search">, multisig: string,
  op: "open" | "close", now = Date.now()) {
  return window.location.pathname === location.pathname && window.location.search === location.search &&
    window.location.hash === location.hash && (!location.hash || perpSuggestion(location.hash, multisig, op, now) !== null);
}

export const INVALID_SUGGESTION = "This draft expired, belongs to a different squadron or cannot be verified here. Request a new link.";
export function unsupportedTerms(args: DraftPerpOrderInput): string | null {
  if ((args.vaultIndex ?? 0) !== 0) return "Only vault 0 supports order proposals here.";
  if (args.venue === "percolator") return "Percolator orders are unavailable here.";
  if ((args.maxSlippageBps ?? 0) > 100) return "This order exceeds the limit of 100 basis points of slippage.";
  return null;
}

// USD and USDC are represented in millionths. Never round a supplied amount into another order.
const exactUsd = (amount: string) => /^\d+(?:\.\d{1,6}0*)?$/.test(amount) &&
  compare(amount, "0") > 0 && compare(amount, "18446744073709.551615") <= 0;

type OpenTerms = { request: HedgeRequest; reason: null } | { request: null; reason: string };

export function openSuggestion(args: DraftPerpOrderInput, market: PerpMarket | undefined, heldSol: string): OpenTerms {
  const blocked = (reason: string): OpenTerms => ({ request: null, reason });
  const unavailable = unsupportedTerms(args);
  if (unavailable) return blocked(unavailable);
  if (args.op !== "open" || args.side !== "short" || args.symbol !== "SOL") return blocked("The hedge planner only opens SOL shorts.");
  if (!market || market.symbol !== args.symbol || market.venue !== (args.venue ?? "jupiter") || !market.active) {
    return blocked("The selected market is unavailable. Refresh its status before review.");
  }
  if (market.venue === "phoenix" && args.collateralUsd !== undefined) {
    return blocked("Phoenix uses existing shared margin. An order cannot set this exact collateral amount.");
  }
  if (!exactUsd(args.notionalUsd) || (args.collateralUsd !== undefined && !exactUsd(args.collateralUsd))) {
    return blocked("The requested amounts cannot be represented exactly in millionths of a dollar.");
  }
  try {
    if (compare(args.notionalUsd, multiply(heldSol, market.mark.value)) > 0) {
      return blocked("The requested short exceeds the squadron’s SOL holdings at the current mark.");
    }
    const max = leverageCeiling(market);
    const planned = planHedge(args.notionalUsd, "100", max, market,
      args.maxSlippageBps ?? LIMITS.maxSlippageBps, LIMITS.collateralPlaces);
    const collateralUsd = args.collateralUsd ?? stepCollateral(planned.collateralUsd);
    if (!exactUsd(collateralUsd) || compare(collateralUsd, market.minCollateralUsd) < 0 ||
        compare(multiply(collateralUsd, max), args.notionalUsd) < 0) {
      return blocked("The requested collateral does not meet the venue minimum or leverage limit.");
    }
    return { request: { ...planned, notionalUsd: args.notionalUsd, collateralUsd }, reason: null };
  } catch {
    return blocked("The venue cannot quote this exact amount within its market limits.");
  }
}

export function exactOpenQuote(request: HedgeRequest, quote: PerpQuote) {
  return sameRequest(request, quote.request) && (quote.venue === "jupiter" ||
    (quote.venue === "phoenix" && compare(multiply(quote.sizeBase, quote.expectedPrice), request.notionalUsd) === 0));
}
