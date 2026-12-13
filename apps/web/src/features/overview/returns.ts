/** Read existing public receipt metadata only. A local record proves no chain outcome. */
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { readSubmission, submissionKey } from "../send/receipt.ts";

export type ReturnKey = { kind: "send" | "swap"; key: string };

export function returnKeys(network: Network, multisig: string, creator: string | null, hasPair: boolean) {
  if (!isAddress(multisig) || (network !== "mainnet-beta" && network !== "devnet")) return {};
  // Send's recovery screen is scoped to a device, network and squadron, across members.
  const send = submissionKey(network === "devnet" ? "Devnet" : "Mainnet", multisig);
  // Swap only creates these records on mainnet. Its panel also requires the connected
  // creator and a configured endpoint pair. Keep the key in sync without eager signing imports.
  const swap = network === "mainnet-beta" && hasPair && creator && isAddress(creator)
    ? `opensquadron.swap.pending.v1.${multisig}.${creator}` : undefined;
  return { send, swap };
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
