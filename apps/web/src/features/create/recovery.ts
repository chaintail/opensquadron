import type { Address, Sig } from "@opensquadron/contracts";
import { decodeMultisig } from "@opensquadron/squads";
import { multisigPda } from "@opensquadron/txcheck";
import { decodeBase58, isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { verifiedRead } from "./engine.ts";
import { isWalletKey } from "./model.ts";
import { CREATE_UNDECIDED_MESSAGE, sendAndConfirmCreate } from "./send.ts";
import type { CreateSendOutcome, SendCreateOptions } from "./send.ts";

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

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Owner = Pick<CreationReceipt, "creator" | "network">;
export type Saved = CreationReceipt | "invalid" | "blocked" | null;
export const recoveryKey = ({ network, creator }: Owner) => `opensquadron.creation.v1.${network}.${creator}`;

export function validLabel(text: string) {
  return text.length <= 40 && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

export function loadReceipt(owner: Owner, source?: Store): Saved {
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

export const sameReceipt = (saved: Saved, expected: CreationReceipt) =>
  !!saved && typeof saved === "object" && saved.multisig === expected.multisig && saved.signature === expected.signature;

/** Read after writing. A tab may only clear its own entry, even if another tab finished first. */
export function saveReceipt(ticket: CreationReceipt, source?: Store): boolean {
  try {
    const store = source ?? window.localStorage;
    if (loadReceipt(ticket, store) !== null) return false;
    const { creator, network, multisig, createKey, signature, lastValidBlockHeight, slot, label } = ticket;
    store.setItem(recoveryKey(ticket), JSON.stringify({ creator, network, multisig, createKey, signature, lastValidBlockHeight, slot, label }));
    return sameReceipt(loadReceipt(ticket, store), ticket);
  } catch { return false; }
}

export function clearReceipt(ticket: CreationReceipt, source?: Store): boolean {
  try {
    const store = source ?? window.localStorage;
    if (!sameReceipt(loadReceipt(ticket, store), ticket)) return false;
    store.removeItem(recoveryKey(ticket));
    return loadReceipt(ticket, store) === null;
  } catch { return false; }
}

/** Serialize the check-and-store step across tabs without holding the lock through wallet prompts. */
export async function claimReceipt(ticket: CreationReceipt, current: () => boolean): Promise<boolean> {
  const write = () => current() && saveReceipt(ticket);
  if (!navigator.locks) return write();
  return navigator.locks.request(recoveryKey(ticket), write);
}

type ReconcileOptions = Pick<SendCreateOptions, "rpc" | "endpoints" | "checkBlockhashExpiry" | "signal" | "timeoutMs">;

/**
 * Never accept an unrelated account as proof. A timeout, malformed account, or failed final
 * account read is inconclusive even if the signature aged out. Only the initial send takes bytes.
 */
export async function reconcile(
  ticket: CreationReceipt, options: ReconcileOptions, initialBytes?: string,
): Promise<CreateSendOutcome> {
  const { signature, multisig, lastValidBlockHeight } = ticket;
  const undecided: CreateSendOutcome = { kind: "undecided", message: CREATE_UNDECIDED_MESSAGE, sends: 0, signature };
  try {
    let minSlot = ticket.slot;
    const expiry = options.checkBlockhashExpiry ?? options.rpc.checkBlockhashExpiry?.bind(options.rpc);
    if (!options.endpoints || !expiry || options.endpoints[0].endpoint === options.endpoints[1].endpoint) return undecided;
    const result = await sendAndConfirmCreate({
      ...options, multisig, signature, lastValidBlockHeight,
      checkBlockhashExpiry: async (height) => {
        const decision = await expiry(height);
        if (decision.state === "expired") minSlot = Math.max(minSlot, ...decision.slots);
        return decision;
      },
      signedB64: initialBytes ?? "", resumeOnly: initialBytes === undefined,
    });
    if (options.signal?.aborted) return { ...undecided, sends: result.sends };
    if (result.kind === "undecided") return result;
    if (result.kind === "confirmed" || result.kind === "failed") {
      if (result.signature !== signature || result.status.signature !== signature) return { ...undecided, sends: result.sends };
      minSlot = Math.max(minSlot, result.status.slot);
    }
    const { accounts } = await verifiedRead(options.rpc, [multisig], minSlot);
    const account = accounts[0];
    if (result.kind === "confirmed") {
      if (account) {
        const squad = decodeMultisig(account);
        if (squad.createKey.toBase58() === ticket.createKey && squad.members.some((m) => m.key.toBase58() === ticket.creator)) return result;
      }
    } else if (account === null) return result;
    return { ...undecided, sends: result.sends };
  } catch {
    return undecided;
  }
}
