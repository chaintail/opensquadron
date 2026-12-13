import type { ProposalView } from "@opensquadron/contracts";
import { BATCH_WINDOW, type BatchReview } from "../../data/api/index.ts";

const MAX_ITEM = 0xffff_ffff;

/** Only exact, one-based ordinals fit the Squads u32 item index. */
export function itemNumber(input: string, size = MAX_ITEM): number | null {
  if (!/^[1-9]\d{0,9}$/.test(input)) return null;
  const ordinal = Number(input);
  return ordinal <= Math.min(size, MAX_ITEM) ? ordinal : null;
}

export function firstInGroup(ordinal: number) {
  return ordinal - (ordinal - 1) % BATCH_WINDOW;
}

/** A revised batch may have fewer items. Never carry its previous page
 * selection or an open raw disclosure over to the new account bytes. */
export function batchIdentity(p: ProposalView) {
  return JSON.stringify([p.multisig, p.index, p.pdas.transaction, p.pdas.proposal, p.vaultIndex,
    p.read.accounts.find(a => a.address === p.pdas.transaction)?.dataHash]);
}

type Progress = Pick<BatchReview, "executed" | "size">;

export function consistentProgress(status: ProposalView["status"], { executed, size }: Progress) {
  if (status === "executed") return executed === size;
  if (status === "cancelled" || status === "approved") return !size || executed < size;
  return executed === 0;
}

export function outstanding(p: Pick<ProposalView, "status" | "stale">, { executed, size }: Progress) {
  if (executed >= size || p.status === "cancelled" || p.status === "rejected" ||
      p.status === "executed" || (p.stale && p.status !== "approved")) return null;
  return executed + 1;
}

export function batchFailure(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "NOT_FOUND") return "An account in this group is missing or closed. Its items can’t be shown.";
  if (code === "ENDPOINT_MISMATCH") return "The endpoints disagree. This group is hidden until both reads match.";
  if (code === "INVALID_DATA" || (error instanceof Error && /batch changed/i.test(error.message))) {
    return "The batch changed or the records don’t match. Refresh to check the proposal and items together.";
  }
  return "This group couldn’t be verified. Refresh to check the proposal and items together.";
}
