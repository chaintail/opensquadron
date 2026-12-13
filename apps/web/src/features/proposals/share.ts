import { U64Schema } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";

export interface ShareTarget {
  network: string;
  multisig: string;
  index: string;
  snapshot: { multisig: string };
  proposal: { multisig: string; index: string };
}

/** Share one public lookup. A sign route, a local origin, and wallet or RPC settings must never travel. */
export function proposalLink({ network, multisig, index, snapshot, proposal }: ShareTarget): string | null {
  if (network !== "mainnet-beta" || snapshot.multisig !== multisig || proposal.multisig !== multisig ||
      proposal.index !== index || !isAddress(multisig) || index.length > 20 || index === "0" ||
      !U64Schema.safeParse(index).success) return null;
  return "https://app.opensquadron.com/s/" + multisig + "/proposals/" + index;
}
