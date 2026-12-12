import type { Address, Ix } from "@opensquadron/contracts";
import type { JupiterSwapClient } from "@opensquadron/swap";
import { sha256Hex } from "@opensquadron/txcheck";

// Event time comes from the paired companion. A site blockhash is never a
// freshness witness and is never submitted as part of a Squads proposal.
export const SITE_LIFETIME = 90_000;
export interface SiteGrant {
  readonly origin: string;
  readonly receivedAt: number;
  readonly isCurrent: () => boolean;
}
export interface SiteBinding extends SiteGrant {
  readonly requestHash: string;
  readonly instructionHash: string;
  readonly slot: number;
  readonly tables: readonly { address: Address; dataHash: string }[];
  readonly labels: readonly string[];
  readonly marketOutRaw: string;
}

export function siteCurrent(grant: SiteGrant, now = Date.now()): boolean {
  try {
    return Number.isSafeInteger(grant.receivedAt) && now >= grant.receivedAt &&
      now - grant.receivedAt < SITE_LIFETIME && grant.isCurrent() === true;
  } catch { return false; }
}

// Solana combines privileges across instructions. Compare these effective
// privileges after compilation, preserving repeated keys and their order.
export function instructionHash(instructions: readonly Ix[]) {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(instructions.map(ix =>
    [ix.programId, ix.dataB64, ix.keys.map(k => [k.pubkey, k.isSigner, k.isWritable])]))));
}

export function sameVenues(client: JupiterSwapClient, site: SiteGrant & { labels: readonly string[] }): JupiterSwapClient {
  const { labels } = site;
  return {
    build: params => {
      if (!siteCurrent(site)) throw new Error("Site request ended.");
      return client.build({ ...params, dexes: [...labels], onlyDirectRoutes: labels.length === 1 });
    },
    requestCount: () => client.requestCount(),
  };
}
