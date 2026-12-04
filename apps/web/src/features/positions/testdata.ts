/**
 * Edits for the local data set used by this screen's tests and its browser check: Jupiter positions
 * whose account is the real position address of their owner vault, as the venue derives it.
 * Not imported by the screen.
 */
import type { Address, PerpPosition } from "@opensquadron/contracts";
import { JUPITER_CUSTODIES, JUPITER_POOL, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import { PublicKey } from "@solana/web3.js";

export { localRpcFor } from "./fixturePort.ts";

export function jupiterPositionAccount(owner: Address, symbol: "SOL" | "BTC" | "ETH", side: "long" | "short"): Address {
  const custody = JUPITER_CUSTODIES[symbol];
  const collateral = side === "short" ? JUPITER_CUSTODIES.USDC : custody;
  const seeds = [new TextEncoder().encode("position"), ...[owner, JUPITER_POOL, custody, collateral].map((a) => new PublicKey(a).toBytes()), Uint8Array.of(side === "long" ? 1 : 2)];
  return PublicKey.findProgramAddressSync(seeds, new PublicKey(JUPITER_PROGRAM_ID))[0].toBase58();
}

/** The same position at the address its owner and market derive to; other venues pass unchanged. */
export function withVaultAccounts(p: PerpPosition): PerpPosition {
  if (p.venue !== "jupiter") return p;
  return { ...p, account: jupiterPositionAccount(p.owner, p.symbol as "SOL" | "BTC" | "ETH", p.side) };
}
