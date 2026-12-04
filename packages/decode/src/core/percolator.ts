/** Round-4 ABI; addresses match the pinned VEN-04 deployment and F-12 corpus.
 * No account state, server or RPC participates in this instruction-only decode.
 */
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { DecodedAction } from "@opensquadron/contracts";
import { decodeBase64 } from "./bytes.ts";
import { ByteReader } from "./describe/reader.ts";
import { rawAmount } from "./registry.ts";
import type { InstructionDecoder } from "./registry.ts";

export const PERCOLATOR_PROGRAM_ID = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB";
const DEX = "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn";
const MATCHER = "D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7";
const LP = "FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ";
const MATCHER_CONTEXT = "WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD";
const ASSET = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 };
const MARKETS: Readonly<Record<string, string>> = {
  "4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp": "BTC",
  "74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16": "ETH",
};
const VAULT = PublicKey.findProgramAddressSync([
  new TextEncoder().encode("dvlt"), new PublicKey(DEX).toBytes(),
], new PublicKey(PERCOLATOR_PROGRAM_ID))[0].toBase58();

/** Unsupported modes remain lossless unknown actions through the registry. */
export const decodePercolator: InstructionDecoder = ix => {
  const reader = new ByteReader(decodeBase64(ix.dataB64));
  const op = reader.u8();
  const at = (index: number, signer: boolean, writable: boolean, address?: string): boolean => {
    const key = ix.keys[index];
    return !!key && key.isSigner === signer && key.isWritable === writable &&
      (address === undefined || key.pubkey === address);
  };
  const key = (index: number): string => {
    const value = ix.keys[index]?.pubkey;
    if (!value) throw new Error("Missing Percolator account");
    return value;
  };
  const result = (action: DecodedAction) => ({ actions: [action], flags: [] });
  if (op === 19 && reader.remaining === 0 && ix.keys.length === 3 &&
      at(0, false, true) && at(1, true, false) && at(2, false, true)) {
    // Rent may go to any writable destination. The original Ix is never rewritten.
    return result({ kind: "perp.account", venue: "percolator", op: "close", account: key(0) });
  }
  if (!at(0, false, true, DEX)) return null;
  if (op === 5 && reader.remaining === 0 && ix.keys.length === 3 && at(1, false, true) && at(2, true, false)) {
    return result({ kind: "perp.account", venue: "percolator", op: "create", account: key(1) });
  }
  if ((op === 6 || op === 7) && reader.remaining === 8 && ix.keys.length === 7 &&
      at(1, false, true) && at(2, true, false) &&
      at(3, false, true, getAssociatedTokenAddressSync(new PublicKey(ASSET.mint), new PublicKey(key(2)), true).toBase58()) &&
      at(4, false, false, ASSET.mint) && at(5, false, true, VAULT) && at(6, false, false, TOKEN_PROGRAM_ID.toBase58())) {
    return result({ kind: "perp.collateral", venue: "percolator", direction: op === 6 ? "deposit" : "withdraw",
      asset: ASSET, amount: rawAmount(reader.u64(), 6), account: key(1) });
  }
  if (op === 11 && reader.remaining === 17 && ix.keys.length === 6 &&
      at(1, false, true) && at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false)) {
    const mode = reader.u8(), quantity = reader.u64(), price = reader.u64();
    const market = MARKETS[key(1)];
    if (!market || mode > 1 || quantity === 0n || price === 0n) return null;
    // Both portfolios participate; the corpus's canonical view is the long portfolio.
    return result({ kind: mode === 0 ? "perp.open" : "perp.close", venue: "percolator", market, side: "long",
      sizeBase: rawAmount(quantity, 6), limitPrice: rawAmount(price, 6), settle: "sync", account: key(2) });
  }
  if (op === 23 && reader.remaining === 19 && reader.u8() === 1 && ix.keys.length >= 7 &&
      at(1, false, true) && at(2, true, false) && at(3, false, true, LP) && at(4, false, false, MATCHER) &&
      at(5, false, true, MATCHER_CONTEXT) && at(6, false, true) &&
      ix.keys.slice(7).every((_, offset) => at(offset + 7, false, false)) &&
      new Set(ix.keys.map(k => k.pubkey)).size === ix.keys.length) {
    const mode = reader.u8(), takerIsLong = reader.u8(), quantity = reader.u64(), price = reader.u64();
    const market = MARKETS[key(6)];
    if (!market || mode > 1 || takerIsLong > 1 || quantity === 0n || price === 0n) return null;
    // CLOSE's direction bit still names the position side, not the order's buy/sell direction.
    return result({ kind: mode === 0 ? "perp.open" : "perp.close", venue: "percolator", market,
      side: takerIsLong === 1 ? "long" : "short", sizeBase: rawAmount(quantity, 6), limitPrice: rawAmount(price, 6),
      settle: "sync", account: key(1) });
  }
  // RefreshLeg (10), NETTED, baskets and unbounded prices have no safe semantic action here.
  return null;
};
