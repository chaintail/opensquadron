/** Static payment requests are untrusted form input. They never choose a source or grant a right to propose. */
import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import { associatedTokenAddress } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { isAddress } from "../../app/address.ts";
import { looksLikePayment, paymentAmount, readPaymentRequest } from "../../app/paymentRequest.ts";
import type { PaymentRequest } from "../../app/paymentRequest.ts";
import { verifiedToken } from "../../data/live/tokens.ts";
import { sourceNote, type AccountGroup } from "./accounts.ts";
import { holdingAmount, readAmount, readRecipient, sendLabel } from "./model.ts";
import type { Holding } from "./model.ts";

export type Captured =
  | { kind: "address"; value: string }
  | { kind: "request"; terms: PaymentRequest }
  | { kind: "error"; message: string };

export function captureText(text: string): Captured {
  if (!looksLikePayment(text)) {
    const address = readRecipient(text);
    return address.kind === "ok" ? { kind: "address", value: address.address }
      : { kind: "error", message: "Use a Solana address or a Solana Pay transfer request." };
  }
  const request = readPaymentRequest(text);
  if (!request.ok) return { kind: "error", message: request.error };
  // Preserve address-only clipboard and QR entry. Never strip any supplied terms.
  return text.includes("?") ? { kind: "request", terms: request.value }
    : { kind: "address", value: request.value.recipient };
}

export interface RequestScope {
  network: string;
  multisig: string;
  vaultIndex: number;
  vault: string | undefined;
  holding: Holding | undefined;
  groups: ReadonlyMap<string, AccountGroup>;
  source: string | undefined;
  payer: string | null;
  many: boolean;
  assistant: boolean;
  unavailable: boolean;
}

export function checkRequest(terms: PaymentRequest, scope: RequestScope): Captured {
  const error = (message: string): Captured => ({ kind: "error", message });
  if (scope.assistant) return error("This form came from an assistant draft. Choose Start fresh before using Solana Pay.");
  if (scope.many) return error("Solana Pay needs a single recipient. Keep this list or remove the other recipients before importing.");
  if (scope.network !== "mainnet-beta") return error("Solana Pay requests are for Mainnet. Switch networks in Settings and try again.");
  const { holding, vault, multisig, vaultIndex, source } = scope;
  const known = verifiedToken(terms.mint);
  if (!known) return error("Unrecognized token mint. Ask for a request in a supported asset.");
  if (!holding || scope.unavailable || !vault) return error("Refresh the vault and choose an available asset before importing.");
  const { asset, balance } = holding;
  if (terms.mint !== asset.mint) {
    const wanted = sendLabel(known);
    const group = scope.groups.get(terms.mint);
    if (!group?.available) {
      const detail = group && group.asset.decimals === known.decimals && terms.mint !== "SOL" ? sourceNote(group, wanted) : "";
      return error(`This request needs ${wanted}. ${detail || "Choose a funded vault in Assets."}`);
    }
    return error(`This request is for ${wanted}. You selected ${sendLabel(asset)}. Choose ${wanted} in this vault and try again.`);
  }
  if (known.decimals !== asset.decimals) return error("The token precision doesn’t match the mint. Refresh balances before continuing.");
  const token = balance.tokenAccount;
  if (!isAddress(multisig) || !Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255 ||
      balance.owner !== vault || vault !== vaultPda(multisig, vaultIndex) || balance.holder !== "vault" ||
      balance.vaultIndex !== vaultIndex || balance.asset.mint !== terms.mint || balance.asset.decimals !== known.decimals ||
      balance.amount !== holding.raw || holding.raw === "0") {
    return error("Couldn’t verify the selected vault balance. Refresh balances and try again.");
  }
  if (terms.mint === "SOL" ? !!token || source !== undefined :
    !token || !token.associated || token.state !== "initialized" || token.address !== source ||
    !TOKEN_PROGRAM_IDS.includes(token.program) || !Number.isSafeInteger(token.slot) || token.slot < 0 ||
    token.address !== associatedTokenAddress(vault, terms.mint, token.program)) {
    return error("Couldn’t verify a usable associated account. Refresh balances and select the source account again.");
  }
  if ([multisig, vault, source, terms.mint].includes(terms.recipient))
    return error("Ask for the recipient’s wallet address or another vault.");
  if (terms.mint === "SOL" && terms.recipient === scope.payer)
    return error("SOL to the wallet paying the fee can’t be simulated. Connect another member wallet.");
  if (terms.amount === undefined) return { kind: "request", terms };
  const checked = paymentAmount(terms.amount, asset.decimals);
  if (!checked.ok) return error(checked.error);
  if (readAmount(checked.value.amount, holdingAmount(holding), asset).kind !== "ok")
    return error(`There isn’t enough spendable ${sendLabel(asset)} in Vault ${vaultIndex}. Check the amount or choose a funded vault.`);
  return { kind: "request", terms: { ...terms, amount: checked.value.amount } };
}
