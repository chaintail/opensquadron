/** Read existing public receipt metadata only. A local record proves no chain outcome. */
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { loadReceipt, recoveryKey } from "../create/receipt.ts";
import { readSubmission, submissionKey } from "../send/receipt.ts";

export type ReturnKey = { kind: "send" | "swap"; key: string };

export function returnKeys(network: Network, multisig: string, creator: string | null, hasPair: boolean) {
  if (!isAddress(multisig) || (network !== "mainnet-beta" && network !== "devnet")) return {};
  // Send's recovery screen is scoped to a device, network and squadron, across members.
  const send = submissionKey(network === "devnet" ? "Devnet" : "Mainnet", multisig);
  // Swap only creates these records on mainnet. Its panel also requires the connected
  // creator and a configured endpoint pair. Keep the key in sync without eager signing imports.
  const owner = creator && isAddress(creator) ? { creator, network } : undefined;
  const swap = network === "mainnet-beta" && hasPair && owner
    ? `opensquadron.swap.pending.v1.${multisig}.${creator}` : undefined;
  return { send, swap, create: owner && recoveryKey(owner) };
}

/** This wallet's single creation may belong to a different squadron. The owner
 * reader verifies the public keys, derived address and network before comparison. */
export function creationMatches(
  network: Network, creator: string, multisig: string, source?: Pick<Storage, "getItem">,
): boolean {
  const ticket = loadReceipt({ network, creator }, source);
  return !!ticket && typeof ticket === "object" && ticket.multisig === multisig;
}

/** Only a validated, positive u64 index can reach the UI. Never surface the signature. */
export function returnIndex(record: ReturnKey): string | null {
  try {
    // Swap writes the same three fields to local storage only. Send also reads legacy tabs.
    const result = readSubmission(record.key, record.kind === "swap" ? { current: window.localStorage } : undefined);
    return result.kind === "pending" ? result.receipt.index : null;
  } catch {
    return null;
  }
}
