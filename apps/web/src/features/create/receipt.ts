/** Read-only metadata. Overview and Activity never load the creation or broadcast engine. */
import type { Address, Sig } from "@opensquadron/contracts";
import { multisigPda } from "@opensquadron/txcheck";
import { decodeBase58, isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { isWalletKey } from "./walletKey.ts";

/** Enough public information to check one interrupted broadcast. Never save a signed transaction. */
export interface CreationReceipt {
  network: Network;
  creator: Address;
  multisig: Address;
  createKey: Address;
  signature: Sig;
  lastValidBlockHeight: number;
  slot: number;
  label: string;
}

type Owner = Pick<CreationReceipt, "creator" | "network">;
export type Saved = CreationReceipt | "invalid" | "blocked" | null;
export const recoveryKey = ({ network, creator }: Owner) => `opensquadron.creation.v1.${network}.${creator}`;

export function validLabel(text: string) {
  return text.length <= 40 && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

export function loadReceipt(owner: Owner, source?: Pick<Storage, "getItem">): Saved {
  let raw;
  try { raw = (source ?? window.localStorage).getItem(recoveryKey(owner)); }
  catch { return "blocked"; }
  if (raw === null) return null;
  if (raw.length > 1024) return "invalid";
  try {
    const { creator, network, multisig, createKey, signature, lastValidBlockHeight, slot, label } = JSON.parse(raw) as CreationReceipt;
    if (creator !== owner.creator || network !== owner.network || !isWalletKey(creator) || !isWalletKey(createKey) ||
      !isAddress(multisig) || multisig !== multisigPda(createKey) ||
      typeof signature !== "string" || signature.length > 88 || decodeBase58(signature)?.length !== 64 || /^1+$/.test(signature) ||
      !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1 || !Number.isSafeInteger(slot) || slot < 1 ||
      typeof label !== "string" || !validLabel(label)) return "invalid";
    return { creator, network, multisig, createKey, signature, lastValidBlockHeight, slot, label };
  } catch { return "invalid"; }
}
