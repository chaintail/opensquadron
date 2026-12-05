import type { Address, DecodedAction, Ix, PerpsVenue, RiskFlag } from '@opensquadron/contracts';
import { addressAt, AMM_CTX, ASSET, CORE, DEX, DEX_VAULT, LP, MATCHER, SYSTEM, TOKEN, USDC, decimal, symbolFor, tokenAccount } from './wire.ts';

export const PERCOLATOR_PORTFOLIO_DATA_SIZE = 976;
export const PERCOLATOR_PORTFOLIO_MAGIC = 0x4f4c4650;

export interface PercolatorRefresh {
  mode: 'refresh' | 'forceHaircut' | 'probeBankrupt';
  market: string;
  account: string;
  owner?: string;
}

export interface PercolatorDecodeContext {
  vault?: Address | null;
  percolatorPortfolioOwners?: ReadonlyMap<Address, Address>;
  requireVerifiedPortfolioOwners?: boolean;
  squadronKeys?: ReadonlySet<Address>;
}

export interface PercolatorDecodeResult {
  actions: DecodedAction[];
  flags: RiskFlag[];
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
  if (executable || programOwner !== CORE || data.length !== PERCOLATOR_PORTFOLIO_DATA_SIZE) {
    return null;
  }
  const magic = (data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! << 24)) >>> 0;
  if (magic !== PERCOLATOR_PORTFOLIO_MAGIC) return null;
  if (addressAt(Buffer.from(data), 24) !== DEX) return null;
  return addressAt(Buffer.from(data), 56);
}

const unknownAction = (i: Ix, bytes: Uint8Array): DecodedAction => ({
  kind: 'unknown',
  programId: i.programId,
  accounts: i.keys.map(k => ({ ...k })),
  dataHex: Buffer.from(bytes).toString('hex'),
});

const unknownResult = (i: Ix, bytes: Uint8Array, reason: string, extra: Record<string, string> = {}): PercolatorDecodeResult => ({
  actions: [unknownAction(i, bytes)],
  flags: [{ code: 'UNKNOWN_PROGRAM', severity: 'danger', enforcement: 'advisory', evidence: { programId: i.programId, reason, ...extra } }],
});

function hasPrivileges(keys: Ix['keys'], n: number, requireSigner: boolean, requireWritable: boolean, address?: string): boolean {
  const k = keys[n];
  return !!k && (!requireSigner || k.isSigner) && (!requireWritable || k.isWritable) && (!address || k.pubkey === address);
}

function isFixedAccount(keys: Ix['keys'], n: number, writable: boolean, address?: string): boolean {
  const k = keys[n];
  return !!k && !k.isSigner && k.isWritable === writable && (!address || k.pubkey === address);
}

function portfolioOwnerMatches(portfolio: Address, expectedOwner: Address, context: PercolatorDecodeContext): boolean {
  const verifiedOwner = context.percolatorPortfolioOwners?.get(portfolio);
  if (verifiedOwner !== undefined) return verifiedOwner === expectedOwner;
  return !context.requireVerifiedPortfolioOwners;
}

/** Decode Percolator RefreshLeg (op 10) into its validated fields, supporting compiled message privileges. */
export function decodeRefreshLeg(i: Ix): PercolatorRefresh | null {
  try {
    if (i.programId !== CORE || typeof i.dataB64 !== 'string' || Buffer.from(i.dataB64, 'base64').toString('base64') !== i.dataB64) return null;
    const b = Buffer.from(i.dataB64, 'base64'), keys = i.keys;
    if (b.length !== 2 || b[0] !== 10 || b[1]! > 2) return null;
    if (!isFixedAccount(keys, 0, true, DEX) || !isFixedAccount(keys, 1, true)) return null;
    const market = symbolFor(keys[1]!.pubkey);
    if (!market || !hasPrivileges(keys, 2, false, true)) return null;
    if (b[1] === 1) {
      if (keys.length !== 4 || !hasPrivileges(keys, 3, true, false)) return null;
      return { mode: 'forceHaircut', market, account: keys[2]!.pubkey, owner: keys[3]!.pubkey };
    }
    if (keys.length !== 3) return null;
    return { mode: b[1] === 0 ? 'refresh' : 'probeBankrupt', market, account: keys[2]!.pubkey };
  } catch { return null; }
}

function decodeCoreDetailed(
  i: Ix,
  context: PercolatorDecodeContext,
  boundCounterparty: string | undefined,
  includeRentRecipient: boolean,
): PercolatorDecodeResult | null {
  try {
    if (typeof i.dataB64 !== 'string' || Buffer.from(i.dataB64, 'base64').toString('base64') !== i.dataB64) return null;
    const b = Buffer.from(i.dataB64, 'base64'), keys = i.keys;
    const at = (n: number, signer: boolean, writable: boolean, address?: string) => hasPrivileges(keys, n, signer, writable, address);
    const fixed = (n: number, writable: boolean, address?: string) => isFixedAccount(keys, n, writable, address);
    const ok = (action: DecodedAction): PercolatorDecodeResult => ({ actions: [action], flags: [] });

    if (i.programId === SYSTEM) {
      if (b.length !== 52 || keys.length !== 2 || b.readUInt32LE(0) !== 0 || b.readBigUInt64LE(12) !== 976n || addressAt(b, 20) !== CORE || !at(0, true, true) || !at(1, true, true)) return null;
      return ok({ kind: 'account.create', detail: `Percolator portfolio ${keys[1]!.pubkey}; rent ${b.readBigUInt64LE(4)} lamports` });
    }
    if (i.programId !== CORE) return null;

    if (b.length === 1 && b[0] === 19 && keys.length === 3 && at(0, false, true) && at(1, true, false) && at(2, false, true) &&
      keys[0]!.pubkey !== keys[1]!.pubkey && keys[0]!.pubkey !== keys[2]!.pubkey) {
      const portfolio = keys[0]!.pubkey, authority = keys[1]!.pubkey, recipient = keys[2]!.pubkey;
      // Until every client renders rentRecipient, accept closes only when rent returns to the vault.
      if (recipient !== authority) {
        return unknownResult(i, b, 'closeRentRecipientNotVault');
      }
      const expectedVault = context.vault ?? null;
      if (expectedVault !== null) {
        if (authority !== expectedVault || recipient !== expectedVault) {
          return unknownResult(i, b, 'closeRentRecipientNotVault');
        }
        if (!portfolioOwnerMatches(portfolio, expectedVault, context)) {
          return unknownResult(i, b, 'closeOwnerUnverified');
        }
      } else if (!portfolioOwnerMatches(portfolio, authority, context)) {
        return unknownResult(i, b, 'closeOwnerUnverified');
      }
      return ok({
        kind: 'perp.account',
        venue: 'percolator',
        op: 'close',
        account: portfolio,
        ...(includeRentRecipient ? { rentRecipient: recipient } : {}),
      });
    }

    if (!fixed(0, true, DEX)) return unknownResult(i, b, 'unsupportedOrMalformedInstruction');

    if (b.length === 1 && b[0] === 5 && keys.length === 3 && at(1, false, true) && at(2, true, false)) {
      return ok({ kind: 'perp.account', venue: 'percolator', op: 'create', account: keys[1]!.pubkey });
    }

    if (b.length === 9 && (b[0] === 6 || b[0] === 7) && keys.length === 7 && at(1, false, true) && at(2, true, false) &&
      at(3, false, true, tokenAccount(keys[2]!.pubkey)) && fixed(4, false, USDC) && fixed(5, true, DEX_VAULT) && fixed(6, false, TOKEN)) {
      return ok({ kind: 'perp.collateral', venue: 'percolator', direction: b[0] === 6 ? 'deposit' : 'withdraw', asset: ASSET, amount: decimal(b.readBigUInt64LE(1)), account: keys[1]!.pubkey });
    }

    if (b.length === 2 && b[0] === 10) {
      const refresh = decodeRefreshLeg(i);
      if (!refresh) return unknownResult(i, b, 'unsupportedOrMalformedInstruction');
      return unknownResult(i, b, 'noContractAction', {
        op: 'refreshLeg',
        mode: refresh.mode,
        market: refresh.market,
        account: refresh.account,
        ...(refresh.owner ? { owner: refresh.owner } : {}),
      });
    }

    if (b.length === 18 && b[0] === 11 && (b[1] === 0 || b[1] === 1) && keys.length === 6 && fixed(1, true) && symbolFor(keys[1]!.pubkey) &&
      at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false) && b.readBigUInt64LE(2) > 0n && b.readBigUInt64LE(10) > 0n) {
      const longPortfolio = keys[2]!.pubkey, longOwner = keys[3]!.pubkey;
      const shortPortfolio = keys[4]!.pubkey, shortOwner = keys[5]!.pubkey;
      if (longPortfolio === shortPortfolio) {
        return unknownResult(i, b, 'bilateralAliasedPortfolio');
      }
      const expectedVault = context.vault ?? null;
      let vaultIsLong: boolean;
      if (expectedVault !== null) {
        const longIsVault = longOwner === expectedVault;
        const shortIsVault = shortOwner === expectedVault;
        if (longIsVault && shortIsVault) return unknownResult(i, b, 'bilateralVaultOwnsBothLegs');
        if (!longIsVault && !shortIsVault) return unknownResult(i, b, 'bilateralVaultOwnsNeitherLeg');
        vaultIsLong = longIsVault;
        if (boundCounterparty !== undefined) {
          const otherPortfolio = vaultIsLong ? shortPortfolio : longPortfolio;
          if (otherPortfolio !== boundCounterparty) return unknownResult(i, b, 'bilateralVaultOwnsNeitherLeg');
        }
      } else if (boundCounterparty !== undefined) {
        if (longOwner === shortOwner) return unknownResult(i, b, 'bilateralVaultOwnsBothLegs');
        if (shortPortfolio === boundCounterparty) vaultIsLong = true;
        else if (longPortfolio === boundCounterparty) vaultIsLong = false;
        else return unknownResult(i, b, 'bilateralVaultOwnsNeitherLeg');
      } else {
        return unknownResult(i, b, 'bilateralNoVault');
      }
      const otherOwner = vaultIsLong ? shortOwner : longOwner;
      if (context.squadronKeys?.has(otherOwner)) {
        return unknownResult(i, b, 'bilateralSquadronCounterparty');
      }
      if (
        !portfolioOwnerMatches(longPortfolio, longOwner, context) ||
        !portfolioOwnerMatches(shortPortfolio, shortOwner, context)
      ) {
        return unknownResult(i, b, 'bilateralOwnerUnverified');
      }
      const side: 'long' | 'short' = vaultIsLong ? 'long' : 'short';
      const account = vaultIsLong ? longPortfolio : shortPortfolio;
      const counterparty = vaultIsLong
        ? { account: shortPortfolio, side: 'short' as const }
        : { account: longPortfolio, side: 'long' as const };
      return ok({
        kind: b[1] === 0 ? 'perp.open' : 'perp.close',
        venue: 'percolator',
        market: symbolFor(keys[1]!.pubkey)!,
        side,
        sizeBase: decimal(b.readBigUInt64LE(2)),
        limitPrice: decimal(b.readBigUInt64LE(10)),
        settle: 'sync',
        account,
        counterparty,
      });
    }

    if (b.length === 20 && b[0] === 23 && b[1] === 1 && (b[2] === 0 || b[2] === 1) && (b[3] === 0 || b[3] === 1) && keys.length >= 7 &&
      at(1, false, true) && at(2, true, false) && fixed(3, true, LP) && fixed(4, false, MATCHER) && fixed(5, true, AMM_CTX) && fixed(6, true) &&
      symbolFor(keys[6]!.pubkey) && keys.slice(7).every(k => !k.isSigner) && new Set(keys.map(k => k.pubkey)).size === keys.length &&
      b.readBigUInt64LE(4) > 0n && b.readBigUInt64LE(12) > 0n) {
      // CLOSE's direction bit names the position side being reduced, not buy/sell.
      return ok({
        kind: b[2] === 0 ? 'perp.open' : 'perp.close',
        venue: 'percolator',
        market: symbolFor(keys[6]!.pubkey)!,
        side: b[3] === 1 ? 'long' : 'short',
        sizeBase: decimal(b.readBigUInt64LE(4)),
        limitPrice: decimal(b.readBigUInt64LE(12)),
        settle: 'sync',
        account: keys[1]!.pubkey,
      });
    }

    return unknownResult(i, b, 'unsupportedOrMalformedInstruction');
  } catch { return null; }
}

/** Full context-aware Percolator decoder matching @opensquadron/decode, Kotlin and Swift. */
export function decodePercolatorInstruction(i: Ix, context: PercolatorDecodeContext = {}): PercolatorDecodeResult {
  const result = decodeCoreDetailed(i, context, undefined, true);
  if (result) return result;
  let bytes: Uint8Array;
  try { bytes = Buffer.from(i.dataB64, 'base64'); } catch { bytes = new Uint8Array(); }
  return unknownResult(i, bytes, i.programId === CORE ? 'unsupportedOrMalformedInstruction' : 'unregisteredProgram');
}

export const decode: PerpsVenue['decode'] = i => decodeCoreDetailed(i, {}, undefined, false)?.actions[0] ?? null;

/** Bind the configured proof counterparty (and optional verified vault context), so the displayed bilateral side belongs to the vault. */
export function bilateralDecoder(counterparty: string, context: PercolatorDecodeContext = {}): PerpsVenue['decode'] {
  return i => decodeCoreDetailed(i, context, counterparty, Boolean(context.vault))?.actions[0] ?? null;
}

export const explainError: PerpsVenue['explainError'] = code => {
  if ([106, 122, 300, 301, 302, 604, 606].includes(code)) return 'staleOracle';
  if (code === 600) return 'venueRefusesFill';
  if (code === 130) return 'priceBandPassed';
  if (code === 107) return 'insufficientFunds';
  if ([100, 101, 102, 103, 104, 105, 115].includes(code)) return 'programError';
  return null;
};
