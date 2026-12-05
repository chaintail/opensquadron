/** Round-4 ABI; addresses match the pinned VEN-04 deployment and F-12 corpus.
 * Pure local decoding: verified vault/portfolio context comes from the caller's two-endpoint reads.
 */
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { Address, DecodedAction, Ix } from "@opensquadron/contracts";
import { decodeBase64, encodeHex } from "./bytes.ts";
import { ByteReader } from "./describe/reader.ts";
import { rawAmount, riskFlag } from "./registry.ts";
import type { DecodeContext, DecodeResult, InstructionDecoder } from "./registry.ts";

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

export const PERCOLATOR_PORTFOLIO_DATA_SIZE = 976;
export const PERCOLATOR_PORTFOLIO_MAGIC = 0x4f4c4650;

export interface PercolatorRefresh {
  mode: "refresh" | "forceHaircut" | "probeBankrupt";
  market: string;
  account: string;
  owner?: string;
}

/**
 * Validates a raw Percolator portfolio account for the pinned program and DEX, returning its
 * owner address or null if the account does not match the pinned portfolio layout.
 */
export function parsePercolatorPortfolioOwner(
  programOwner: Address,
  executable: boolean,
  data: Uint8Array,
): Address | null {
  if (executable || programOwner !== PERCOLATOR_PROGRAM_ID || data.length !== PERCOLATOR_PORTFOLIO_DATA_SIZE) {
    return null;
  }
  const magic = (data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! << 24)) >>> 0;
  if (magic !== PERCOLATOR_PORTFOLIO_MAGIC) return null;
  const dex = new PublicKey(data.subarray(24, 56)).toBase58();
  if (dex !== DEX) return null;
  return new PublicKey(data.subarray(56, 88)).toBase58();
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

function portfolioOwnerMatches(portfolio: Address, expectedOwner: Address, context: DecodeContext): boolean {
  const verifiedOwner = context.percolatorPortfolioOwners?.get(portfolio);
  if (verifiedOwner !== undefined) return verifiedOwner === expectedOwner;
  return !context.requireVerifiedPortfolioOwners;
}

function unknownWithReason(ix: Ix, bytes: Uint8Array, reason: string, extra: Record<string, string> = {}): DecodeResult {
  return {
    actions: [{ kind: "unknown", programId: ix.programId, accounts: ix.keys.map(k => ({ ...k })), dataHex: encodeHex(bytes) }],
    flags: [riskFlag("UNKNOWN_PROGRAM", { programId: ix.programId, reason, ...extra })],
  };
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
export const decodePercolator: InstructionDecoder = (ix, context) => {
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
  const result = (action: DecodedAction): DecodeResult => ({ actions: [action], flags: [] });

  if (op === 19 && reader.remaining === 0 && ix.keys.length === 3 &&
      at(0, false, true) && at(1, true, false) && at(2, false, true) &&
      key(0) !== key(1) && key(0) !== key(2)) {
    const portfolio = key(0), authority = key(1), recipient = key(2);
    // Until every client renders rentRecipient, accept closes only when rent returns to the vault.
    if (recipient !== authority) {
      return unknownWithReason(ix, bytes, "closeRentRecipientNotVault");
    }
    const expectedVault = context.vault ?? null;
    if (expectedVault !== null) {
      if (authority !== expectedVault || recipient !== expectedVault) {
        return unknownWithReason(ix, bytes, "closeRentRecipientNotVault");
      }
      if (!portfolioOwnerMatches(portfolio, expectedVault, context)) {
        return unknownWithReason(ix, bytes, "closeOwnerUnverified");
      }
    } else if (!portfolioOwnerMatches(portfolio, authority, context)) {
      return unknownWithReason(ix, bytes, "closeOwnerUnverified");
    }
    return result({ kind: "perp.account", venue: "percolator", op: "close", account: portfolio, rentRecipient: recipient });
  }

  if (!fixed(0, true, DEX)) return null;

  if (op === 5 && reader.remaining === 0 && ix.keys.length === 3 && at(1, false, true) && at(2, true, false)) {
    return result({ kind: "perp.account", venue: "percolator", op: "create", account: key(1) });
  }

  if ((op === 6 || op === 7) && reader.remaining === 8 && ix.keys.length === 7 &&
      at(1, false, true) && at(2, true, false) &&
      at(3, false, true, getAssociatedTokenAddressSync(new PublicKey(ASSET.mint), new PublicKey(key(2)), true).toBase58()) &&
      fixed(4, false, ASSET.mint) && fixed(5, true, VAULT) && fixed(6, false, TOKEN_PROGRAM_ID.toBase58())) {
    return result({
      kind: "perp.collateral",
      venue: "percolator",
      direction: op === 6 ? "deposit" : "withdraw",
      asset: ASSET,
      amount: rawAmount(reader.u64(), 6),
      account: key(1),
    });
  }

  if (op === 10) {
    const refresh = decodePercolatorRefresh(ix);
    if (!refresh) return null;
    return unknownWithReason(ix, bytes, "noContractAction", {
      op: "refreshLeg",
      mode: refresh.mode,
      market: refresh.market,
      account: refresh.account,
      ...(refresh.owner ? { owner: refresh.owner } : {}),
    });
  }

  if (op === 11 && reader.remaining === 17 && ix.keys.length === 6 &&
      fixed(1, true) && at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false)) {
    const mode = reader.u8(), quantity = reader.u64(), price = reader.u64();
    const market = MARKETS[key(1)];
    if (!market || mode > 1 || quantity === 0n || price === 0n) return null;

    const longPortfolio = key(2), longOwner = key(3);
    const shortPortfolio = key(4), shortOwner = key(5);
    if (longPortfolio === shortPortfolio) {
      return unknownWithReason(ix, bytes, "bilateralAliasedPortfolio");
    }
    const expectedVault = context.vault ?? null;
    if (expectedVault === null) {
      return unknownWithReason(ix, bytes, "bilateralNoVault");
    }
    const vaultIsLong = longOwner === expectedVault;
    const vaultIsShort = shortOwner === expectedVault;
    if (vaultIsLong && vaultIsShort) {
      return unknownWithReason(ix, bytes, "bilateralVaultOwnsBothLegs");
    }
    if (!vaultIsLong && !vaultIsShort) {
      return unknownWithReason(ix, bytes, "bilateralVaultOwnsNeitherLeg");
    }
    const otherOwner = vaultIsLong ? shortOwner : longOwner;
    if (context.squadronKeys?.has(otherOwner)) {
      return unknownWithReason(ix, bytes, "bilateralSquadronCounterparty");
    }
    if (
      !portfolioOwnerMatches(longPortfolio, longOwner, context) ||
      !portfolioOwnerMatches(shortPortfolio, shortOwner, context)
    ) {
      return unknownWithReason(ix, bytes, "bilateralOwnerUnverified");
    }
    const side: "long" | "short" = vaultIsLong ? "long" : "short";
    const account = vaultIsLong ? longPortfolio : shortPortfolio;
    const counterparty = vaultIsLong
      ? { account: shortPortfolio, side: "short" as const }
      : { account: longPortfolio, side: "long" as const };
    return result({
      kind: mode === 0 ? "perp.open" : "perp.close",
      venue: "percolator",
      market,
      side,
      sizeBase: rawAmount(quantity, 6),
      limitPrice: rawAmount(price, 6),
      settle: "sync",
      account,
      counterparty,
    });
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
    return result({
      kind: mode === 0 ? "perp.open" : "perp.close",
      venue: "percolator",
      market,
      side: takerIsLong === 1 ? "long" : "short",
      sizeBase: rawAmount(quantity, 6),
      limitPrice: rawAmount(price, 6),
      settle: "sync",
      account: key(1),
    });
  }

  // NETTED, baskets and unbounded prices have no safe semantic action here.
  return null;
};
