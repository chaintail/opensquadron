import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@opensquadron/swap";
import { vaultPda } from "@opensquadron/txcheck";
import { isAddress } from "../../app/address.ts";
import { readPasted } from "./parse.ts";
import type { Pasted } from "./parse.ts";

export interface AppRequest {
  multisig: string;
  vaultIndex: number;
  vaultAddress: string;
  origin: string;
  transaction: string;
}

export type AppResult = { status: "submitted" | "pending"; index: string };
export interface AppGrant {
  receivedAt: number;
  isCurrent: () => boolean;
  disconnect: (separateSwapPath?: string) => void;
}

export type AppRequestProps = AppRequest & {
  grant?: AppGrant;
  onReject: () => void;
  onResult: (value: AppResult) => void;
};

export function requestsSwap({ message }: Extract<Pasted, { kind: "ok" }>) {
  return message.compiledInstructions.some(ix =>
    message.staticAccountKeys[ix.programIdIndex]?.toBase58() === JUPITER_AGGREGATOR_PROGRAM_ID);
}

export function grantCurrent(grant?: AppGrant) {
  try { return !grant || grant.isCurrent() === true; }
  catch { return false; }
}

type RequestCheck = { ok: false; message: string } | { ok: true; pasted: Extract<Pasted, { kind: "ok" }> };

/** An app can suggest one unsigned vault transaction. It cannot name another payer or import a signature. */
export function checkRequest(request: AppRequest, network: string): RequestCheck {
  const { origin, multisig, vaultAddress, vaultIndex, transaction } = request;
  if (network !== "mainnet-beta") return { ok: false, message: "App requests require Mainnet. Return to the site and request a new review." };
  try {
    const site = new URL(origin);
    if (site.protocol !== "https:" || site.origin !== origin) throw new Error();
  } catch {
    return { ok: false, message: "The requesting site could not be verified." };
  }
  try {
    if (typeof multisig !== "string" || !isAddress(multisig) || !Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255 ||
        vaultPda(multisig, vaultIndex) !== vaultAddress) throw new Error();
  } catch {
    return { ok: false, message: "The requested address doesn’t match this squadron and vault." };
  }
  const pasted = typeof transaction === "string" ? readPasted(transaction) : null;
  if (pasted?.kind !== "ok" || pasted.envelope !== "transaction" || pasted.format !== "base64" ||
      btoa(String.fromCharCode(...pasted.bytes)) !== transaction)
    return { ok: false, message: "Ask the site for one complete unsigned transaction in canonical base64. It can contain several payments." };
  if (pasted.signatures !== 0) return { ok: false, message: "This request already contains a signature. Ask for an unsigned transaction." };
  if (pasted.message.staticAccountKeys[0]?.toBase58() !== vaultAddress)
    return { ok: false, message: "The requesting site must use this vault as the transaction fee payer." };
  if (pasted.message.header.numRequiredSignatures !== 1)
    return { ok: false, message: "This request needs a signature outside the vault." };
  return { ok: true, pasted };
}
