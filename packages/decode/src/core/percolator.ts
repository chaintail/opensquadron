/** Round-4 ABI; addresses match the pinned VEN-04 deployment and F-12 corpus.
 * No account state, server or RPC participates in this instruction-only decode.
 */
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { DecodedAction, Ix } from "@opensquadron/contracts";
import { decodeBase64, encodeHex } from "./bytes.ts";
import { ByteReader } from "./describe/reader.ts";
import { rawAmount, riskFlag } from "./registry.ts";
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

export interface PercolatorRefresh {
  mode: "refresh" | "forceHaircut" | "probeBankrupt";
  market: string;
  account: string;
  owner?: string;
}

/** Check minimum required privileges so compiled Squads/Solana messages (which union privileges
 *  across instructions and mark payerKey as a writable signer) decode without rejecting promoted bits. */
function hasPrivileges(ix: Ix, index: number, requireSigner: boolean, requireWritable: boolean, address?: string): boolean {
  const meta = ix.keys[index];
  return !!meta && (!requireSigner || meta.isSigner) && (!requireWritable || meta.isWritable) &&
    (address === undefined || meta.pubkey === address);
}

/** Fixed program/state/mint accounts keep exact non-signer and writability flags even after message compilation. */
function isFixedAccount(ix: Ix, index: number, writable: boolean, address?: string): boolean {
  const meta = ix.keys[index];
  return !!meta && !meta.isSigner && meta.isWritable === writable &&
    (address === undefined || meta.pubkey === address);
}

function orientBilateral(ix: Ix, counterpartyPortfolio?: string): { side: "long" | "short"; account: string } | null {
  const longPortfolio = ix.keys[2]?.pubkey, longOwner = ix.keys[3];
  const shortPortfolio = ix.keys[4]?.pubkey, shortOwner = ix.keys[5];
  if (!longPortfolio || !longOwner || !shortPortfolio || !shortOwner) return null;
  if (longPortfolio === shortPortfolio || longOwner.pubkey === shortOwner.pubkey) return null;
  if (counterpartyPortfolio !== undefined) {
    if (longPortfolio === counterpartyPortfolio) return { side: "short", account: shortPortfolio };
    if (shortPortfolio === counterpartyPortfolio) return { side: "long", account: longPortfolio };
    return null;
  }
  const longW = longOwner.isWritable, shortW = shortOwner.isWritable;
  const longPda = !PublicKey.isOnCurve(new PublicKey(longOwner.pubkey).toBytes());
  const shortPda = !PublicKey.isOnCurve(new PublicKey(shortOwner.pubkey).toBytes());
  const byWritable: "long" | "short" | null = longW !== shortW ? (longW ? "long" : "short") : null;
  const byPda: "long" | "short" | null = longPda !== shortPda ? (longPda ? "long" : "short") : null;
  if (byWritable && byPda && byWritable !== byPda) return null;
  const side = byWritable ?? byPda;
  if (!side) return null;
  return { side, account: side === "long" ? longPortfolio : shortPortfolio };
}

/** Decode Percolator RefreshLeg (op 10) into its validated fields, supporting compiled message privileges. */
export function decodePercolatorRefresh(ix: Ix): PercolatorRefresh | null {
  if (ix.programId !== PERCOLATOR_PROGRAM_ID) return null;
  let bytes: Uint8Array;
  try { bytes = decodeBase64(ix.dataB64); } catch { return null; }
  if (bytes.length !== 2 || bytes[0] !== 10) return null;
  const flag = bytes[1]!;
  if (flag > 2) return null;
  if (!isFixedAccount(ix, 0, true, DEX) || !isFixedAccount(ix, 1, true)) return null;
  const market = MARKETS[ix.keys[1]!.pubkey];
  if (!market || !hasPrivileges(ix, 2, false, true)) return null;
  if (flag === 1) {
    if (ix.keys.length !== 4 || !hasPrivileges(ix, 3, true, false)) return null;
    return { mode: "forceHaircut", market, account: ix.keys[2]!.pubkey, owner: ix.keys[3]!.pubkey };
  }
  if (ix.keys.length !== 3) return null;
  return { mode: flag === 0 ? "refresh" : "probeBankrupt", market, account: ix.keys[2]!.pubkey };
}

/** Unsupported modes remain lossless unknown actions through the registry. */
export const decodePercolator: InstructionDecoder = ix => {
  const bytes = decodeBase64(ix.dataB64);
  const reader = new ByteReader(bytes);
  const op = reader.u8();
  const at = (index: number, signer: boolean, writable: boolean, address?: string): boolean =>
    hasPrivileges(ix, index, signer, writable, address);
  const fixed = (index: number, writable: boolean, address?: string): boolean =>
    isFixedAccount(ix, index, writable, address);
  const key = (index: number): string => {
    const value = ix.keys[index]?.pubkey;
    if (!value) throw new Error("Missing Percolator account");
    return value;
  };
  const result = (action: DecodedAction) => ({ actions: [action], flags: [] });
  if (op === 19 && reader.remaining === 0 && ix.keys.length === 3 &&
      at(0, false, true) && at(1, true, false) && at(2, false, true) &&
      key(0) !== key(1) && key(0) !== key(2)) {
    // Rent may go to any writable destination (including the signing authority). Original Ix is never rewritten.
    return result({ kind: "perp.account", venue: "percolator", op: "close", account: key(0) });
  }
  if (!fixed(0, true, DEX)) return null;
  if (op === 5 && reader.remaining === 0 && ix.keys.length === 3 && at(1, false, true) && at(2, true, false)) {
    return result({ kind: "perp.account", venue: "percolator", op: "create", account: key(1) });
  }
  if ((op === 6 || op === 7) && reader.remaining === 8 && ix.keys.length === 7 &&
      at(1, false, true) && at(2, true, false) &&
      at(3, false, true, getAssociatedTokenAddressSync(new PublicKey(ASSET.mint), new PublicKey(key(2)), true).toBase58()) &&
      fixed(4, false, ASSET.mint) && fixed(5, true, VAULT) && fixed(6, false, TOKEN_PROGRAM_ID.toBase58())) {
    return result({ kind: "perp.collateral", venue: "percolator", direction: op === 6 ? "deposit" : "withdraw",
      asset: ASSET, amount: rawAmount(reader.u64(), 6), account: key(1) });
  }
  if (op === 10) {
    const refresh = decodePercolatorRefresh(ix);
    if (!refresh) return null;
    // Frozen DecodedAction has no perp.refresh kind; preserve the lossless unknown envelope
    // with structured parsed evidence and its UNKNOWN_PROGRAM warning until contracts add one.
    return {
      actions: [{ kind: "unknown", programId: ix.programId, accounts: ix.keys.map(k => ({ ...k })), dataHex: encodeHex(bytes) }],
      flags: [riskFlag("UNKNOWN_PROGRAM", {
        programId: ix.programId,
        reason: "noContractAction",
        op: "refreshLeg",
        mode: refresh.mode,
        market: refresh.market,
        account: refresh.account,
        ...(refresh.owner ? { owner: refresh.owner } : {}),
      })],
    };
  }
  if (op === 11 && reader.remaining === 17 && ix.keys.length === 6 &&
      fixed(1, true) && at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false)) {
    const mode = reader.u8(), quantity = reader.u64(), price = reader.u64();
    const market = MARKETS[key(1)];
    if (!market || mode > 1 || quantity === 0n || price === 0n) return null;
    const oriented = orientBilateral(ix);
    if (!oriented) return null;
    return result({ kind: mode === 0 ? "perp.open" : "perp.close", venue: "percolator", market, side: oriented.side,
      sizeBase: rawAmount(quantity, 6), limitPrice: rawAmount(price, 6), settle: "sync", account: oriented.account });
  }
  if (op === 23 && reader.remaining === 19 && reader.u8() === 1 && ix.keys.length >= 7 &&
      at(1, false, true) && at(2, true, false) && fixed(3, true, LP) && fixed(4, false, MATCHER) &&
      fixed(5, true, MATCHER_CONTEXT) && fixed(6, true) &&
      ix.keys.slice(7).every(k => !k.isSigner) &&
      new Set(ix.keys.map(k => k.pubkey)).size === ix.keys.length) {
    const mode = reader.u8(), takerIsLong = reader.u8(), quantity = reader.u64(), price = reader.u64();
    const market = MARKETS[key(6)];
    if (!market || mode > 1 || takerIsLong > 1 || quantity === 0n || price === 0n) return null;
    // CLOSE's direction bit still names the position side, not the order's buy/sell direction.
    return result({ kind: mode === 0 ? "perp.open" : "perp.close", venue: "percolator", market,
      side: takerIsLong === 1 ? "long" : "short", sizeBase: rawAmount(quantity, 6), limitPrice: rawAmount(price, 6),
      settle: "sync", account: key(1) });
  }
  // NETTED, baskets and unbounded prices have no safe semantic action here.
  return null;
};
