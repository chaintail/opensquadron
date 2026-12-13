import { decodeMultisig } from "@opensquadron/squads";
import { verifiedRead } from "./engine.ts";
import { loadReceipt, recoveryKey, type CreationReceipt, type Saved } from "./receipt.ts";
import { CREATE_UNDECIDED_MESSAGE, sendAndConfirmCreate } from "./send.ts";
import type { CreateSendOutcome, SendCreateOptions } from "./send.ts";

export { loadReceipt, recoveryKey, validLabel, type CreationReceipt, type Saved } from "./receipt.ts";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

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
export async function claimReceipt(ticket: CreationReceipt, current: () => boolean, reserved: () => void): Promise<boolean> {
  const write = () => {
    if (!current() || !saveReceipt(ticket)) return false;
    // The UI can close after this write, before the browser releases the lock.
    reserved();
    return true;
  };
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
