import { draftPath, parseDraftFragment } from "@opensquadron/contracts/agentic";
import type { DraftRequest } from "@opensquadron/contracts/agentic";
import { isAddress } from "../../app/address.ts";

export interface DraftReview {
  request: DraftRequest;
  expiresAt: number;
}

const positive = (amount: string) => amount.length <= 80 && !amount.startsWith("-") && /[1-9]/.test(amount);
const validAsset = (asset: string) => asset === "SOL" || isAddress(asset);

function meaningful(request: DraftRequest) {
  switch (request.tool) {
    case "draft_transfer":
      return validAsset(request.args.mint) && isAddress(request.args.to) && positive(request.args.amount) &&
        !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(request.args.memo ?? "");
    case "draft_swap":
      return validAsset(request.args.sellMint) && validAsset(request.args.buyMint) &&
        request.args.buyMint !== request.args.sellMint && positive(request.args.sellAmount);
    case "draft_perp_order":
      return positive(request.args.notionalUsd) && (request.args.collateralUsd === undefined || positive(request.args.collateralUsd));
  }
}

/**
 * A handoff is an untrusted suggestion. It cannot carry a signed quote,
 * approval, account state or executable instructions. Compare the entire
 * fragment to the canonical request to rule out duplicate or ignored terms.
 * Normal composers must still verify every amount, vault and account.
 */
export function readDraft(hash: string, multisig: string, now: number): DraftReview | null {
  if (hash.length > 8192 || !isAddress(multisig) || !Number.isSafeInteger(now) || now < 0) return null;
  const match = /^#d=[A-Za-z0-9_-]+&expiresAt=([1-9][0-9]{0,15})$/.exec(hash);
  const expiresAt = Number(match?.[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt - now > 300_000) return null;
  const request = parseDraftFragment(hash);
  if (!request || request.args.multisig !== multisig || !meaningful(request)) return null;
  if (draftPath(multisig, request) + "&expiresAt=" + expiresAt !== "/s/" + multisig + "/draft" + hash) return null;
  return { request, expiresAt };
}

/** Every destination is an editable review surface, never a signing action. */
export function reviewPath(hash: string, multisig: string, now: number): string | null {
  const draft = readDraft(hash, multisig, now);
  if (!draft) return null;
  const request = draft.request;
  const page = request.tool === "draft_transfer" ? "send" : request.tool === "draft_swap" ? "swap"
    : request.args.op === "open" ? "hedge" : "positions";
  return "/s/" + multisig + "/" + page + hash;
}
