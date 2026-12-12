import type { SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import type { DraftTransferInput } from "@opensquadron/contracts/agentic";
import { vaultPda } from "@opensquadron/txcheck";
import { readDraft } from "../mcp/draft.ts";
import { holdingAmount, rawOf, readAmount, readRecipient, transferSources } from "./model.ts";
import type { Holding } from "./model.ts";

export type TransferTerms = Readonly<DraftTransferInput & { vaultIndex: number; memo: string }>;
export type TransferDraft = { terms: TransferTerms; expiresAt: number };
export type DraftCheck = TransferDraft | { problem: string };
export const expiredDraft = "This transfer draft expired. No details were copied. Start fresh or request a new link.";
export const changedDraft = "The draft link changed. Start fresh or reopen the original link to review it.";
const incompatible = "This transfer link is invalid, incomplete or for another squadron. No details were copied.";

export function hasDraftQuery(search: string): boolean {
  return [...new URLSearchParams(search).keys()].some(key =>
    /^(?:d|draft|expiresAt|amount|memo|tool|multisig|vaultIndex)$/i.test(key.trim()));
}

/** A transfer link may supply only one canonical fragment. Keep the entered amounts as strings. */
export function checkTransferDraft(hash: string, search: string, multisig: string, now: number): DraftCheck {
  if (search) return { problem: "A transfer draft cannot include query parameters. Use the original link without added terms." };
  const parsed = readDraft(hash, multisig, now);
  if (!parsed) {
    const expiry = Number(/^#d=[A-Za-z0-9_-]+&expiresAt=([1-9][0-9]{0,15})$/.exec(hash)?.[1]);
    return { problem: Number.isSafeInteger(expiry) && expiry <= now ? expiredDraft : incompatible };
  }
  if (parsed.request.tool !== "draft_transfer") return { problem: "Only transfer drafts can open in Send." };
  const args = parsed.request.args;
  const memo = args.memo ?? "";
  if (memo.length > 64 || memo.trim() !== memo || /[\u2028\u2029]/u.test(memo) ||
      new TextDecoder().decode(new TextEncoder().encode(memo)) !== memo) {
    return { problem: "Send cannot copy this memo exactly. Use a single line of up to 64 characters without spaces at either end." };
  }
  if (readRecipient(args.to).kind !== "ok" || args.to === multisig) {
    return { problem: "The draft recipient is unavailable. Choose a different wallet or vault." };
  }
  return { terms: { ...args, vaultIndex: args.vaultIndex ?? 0, memo }, expiresAt: parsed.expiresAt };
}

export type DraftSource = { holding: Holding; vault: string } | { problem: string };

/** Never fall back to the highest-value asset, a different account or a rounded amount. */
export function checkDraftSource(
  terms: TransferTerms,
  squadron: Pick<SquadronSnapshot, "multisig" | "vaults">,
  balances: readonly ValuedBalance[],
): DraftSource {
  const { mint, vaultIndex, amount, to } = terms;
  const name = `Vault ${vaultIndex}`;
  const vaults = squadron.vaults.filter(v => v.index === vaultIndex);
  const vault = vaults[0]?.address;
  if (squadron.multisig !== terms.multisig || vaults.length !== 1 || !vault) {
    return { problem: `${name} is unavailable in this squadron. Choose a different vault in a new transfer.` };
  }
  // A snapshot and its balances may agree on the same incorrect address.
  try {
    if (vault !== vaultPda(terms.multisig, vaultIndex)) {
      return { problem: `${name} does not match the address derived from this squadron. No details were copied.` };
    }
  } catch {
    return { problem: `Couldn’t verify ${name} for this squadron. No details were copied.` };
  }
  if (vault === to) return { problem: "The recipient matches the source vault. Choose another address in a new transfer." };
  const { rows, multiple } = transferSources(balances, vaultIndex);
  if (multiple.has(mint)) return { problem: `The selected token is split across multiple accounts in ${name}.` };
  const holding = rows.find(row => row.asset.mint === mint);
  if (!holding || holding.balance.owner !== vault || (mint === "SOL" && holding.asset.decimals !== 9)) {
    return { problem: `This asset is unavailable in ${name}. No other asset was selected.` };
  }
  try {
    const { asset } = holding;
    const check = readAmount(amount, holdingAmount(holding), asset);
    if (check.kind === "over") return { problem: `The amount exceeds the balance in ${name}.` };
    if (check.kind === "reserve") return { problem: `This amount leaves too little SOL in ${name} for rent.` };
    if (check.kind !== "ok") return { problem: `This amount does not fit the asset’s precision of ${asset.decimals} decimal places.` };
    rawOf(amount, asset);
    return { holding, vault };
  } catch {
    return { problem: "Send cannot represent this token amount exactly. No details were copied." };
  }
}
