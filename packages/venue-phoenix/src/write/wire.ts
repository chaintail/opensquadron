import { PublicKey } from '@solana/web3.js';
import type { Address, AssetRef, PerpSymbol } from '@opensquadron/contracts';
import { TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import { associatedTokenAddress } from '@opensquadron/solana';
import {
  PHOENIX_ASSET_IDS,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_MARKETS,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import { concatBytes, utf8Bytes, writeU128LE, writeU32LE, writeU64LE } from './bytes.ts';
import { KIT_ACCOUNT_ROLE } from './kit.ts';
import type { KitAccountMeta, KitInstruction } from './kit.ts';

export const SYSTEM_PROGRAM_ID: Address = '11111111111111111111111111111111';
export const ASSOCIATED_TOKEN_PROGRAM_ID: Address = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/** Mainnet Phoenix wrapped USDC canonical mint, vaults, arenas and queue (verified in G-X1b). */
export const PHOENIX_CANONICAL_MINT: Address = 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A';
export const PHOENIX_GLOBAL_VAULT: Address = 'csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu';
export const PHOENIX_EMBER_VAULT: Address = 'FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq';
export const PHOENIX_WITHDRAW_QUEUE: Address = '3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K';
export const PHOENIX_GTI_HEADER: Address = 'HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK';
export const PHOENIX_ATB_HEADER: Address = '2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok';

export const PHOENIX_USDC_ASSET: Readonly<AssetRef> = Object.freeze({
  mint: PHOENIX_USDC_MINT,
  symbol: 'USDC',
  decimals: 6,
});

export interface PhoenixMarketPin {
  readonly symbol: PerpSymbol;
  readonly market: Address;
  readonly assetId: number;
  readonly tickSize: bigint;
  readonly baseLotDecimals: number;
  readonly spline: Address;
}

export function phoenixSplineCollectionAddress(
  market: Address,
  programId: Address = PHOENIX_ETERNAL_PROGRAM_ID,
): Address {
  return PublicKey.findProgramAddressSync(
    [utf8Bytes('spline'), new PublicKey(market).toBytes()],
    new PublicKey(programId),
  )[0].toBase58();
}

export function phoenixTraderAddress(
  authority: Address,
  traderPdaIndex = 0,
  subaccountIndex = 0,
  programId: Address = PHOENIX_ETERNAL_PROGRAM_ID,
): Address {
  if (!Number.isInteger(traderPdaIndex) || traderPdaIndex < 0 || traderPdaIndex > 255) {
    throw new RangeError('Trader PDA index must be in 0..255');
  }
  if (!Number.isInteger(subaccountIndex) || subaccountIndex < 0 || subaccountIndex > 100) {
    throw new RangeError('Trader subaccount index must be in 0..100');
  }
  return PublicKey.findProgramAddressSync(
    [utf8Bytes('trader'), new PublicKey(authority).toBytes(), Uint8Array.of(traderPdaIndex), Uint8Array.of(subaccountIndex)],
    new PublicKey(programId),
  )[0].toBase58();
}

export function phoenixLogAuthorityAddress(programId: Address = PHOENIX_ETERNAL_PROGRAM_ID): Address {
  return PublicKey.findProgramAddressSync([utf8Bytes('log')], new PublicKey(programId))[0].toBase58();
}

export function phoenixGlobalConfigAddress(programId: Address = PHOENIX_ETERNAL_PROGRAM_ID): Address {
  return PublicKey.findProgramAddressSync([utf8Bytes('global')], new PublicKey(programId))[0].toBase58();
}

export function phoenixGlobalVaultAddress(
  canonicalMint: Address = PHOENIX_CANONICAL_MINT,
  programId: Address = PHOENIX_ETERNAL_PROGRAM_ID,
): Address {
  return PublicKey.findProgramAddressSync(
    [utf8Bytes('vault'), new PublicKey(canonicalMint).toBytes()],
    new PublicKey(programId),
  )[0].toBase58();
}

export function phoenixEmberStateAddress(eternalProgramId: Address = PHOENIX_ETERNAL_PROGRAM_ID): Address {
  return PublicKey.findProgramAddressSync(
    [new PublicKey(eternalProgramId).toBytes(), utf8Bytes('state')],
    new PublicKey(PHOENIX_EMBER_PROGRAM_ID),
  )[0].toBase58();
}

export function phoenixEmberVaultAddress(eternalProgramId: Address = PHOENIX_ETERNAL_PROGRAM_ID): Address {
  return PublicKey.findProgramAddressSync(
    [new PublicKey(eternalProgramId).toBytes(), utf8Bytes('vault')],
    new PublicKey(PHOENIX_EMBER_PROGRAM_ID),
  )[0].toBase58();
}

export function phoenixArenaAddress(
  kind: 'gti' | 'atb',
  arenaIndex: number,
  programId: Address = PHOENIX_ETERNAL_PROGRAM_ID,
): Address {
  if (!Number.isInteger(arenaIndex) || arenaIndex < 1 || arenaIndex > 255) {
    throw new RangeError('Additional arena index must be in 1..255');
  }
  const seed = kind === 'gti' ? 'global_trader_index' : 'active_trader_buffer';
  return PublicKey.findProgramAddressSync(
    [utf8Bytes(seed), Uint8Array.of(arenaIndex)],
    new PublicKey(programId),
  )[0].toBase58();
}

export const PHOENIX_MARKET_PINS: Readonly<Record<PerpSymbol, PhoenixMarketPin>> = Object.freeze({
  SOL: Object.freeze({
    symbol: 'SOL',
    market: PHOENIX_MARKETS.SOL,
    assetId: PHOENIX_ASSET_IDS.SOL,
    tickSize: 100n,
    baseLotDecimals: 2,
    spline: phoenixSplineCollectionAddress(PHOENIX_MARKETS.SOL),
  }),
  BTC: Object.freeze({
    symbol: 'BTC',
    market: PHOENIX_MARKETS.BTC,
    assetId: PHOENIX_ASSET_IDS.BTC,
    tickSize: 100n,
    baseLotDecimals: 4,
    spline: phoenixSplineCollectionAddress(PHOENIX_MARKETS.BTC),
  }),
  ETH: Object.freeze({
    symbol: 'ETH',
    market: PHOENIX_MARKETS.ETH,
    assetId: PHOENIX_ASSET_IDS.ETH,
    tickSize: 100n,
    baseLotDecimals: 3,
    spline: phoenixSplineCollectionAddress(PHOENIX_MARKETS.ETH),
  }),
});

export function marketPinByAddress(marketAddress: Address): PhoenixMarketPin | undefined {
  for (const symbol of ['SOL', 'BTC', 'ETH'] as const) {
    if (PHOENIX_MARKET_PINS[symbol].market === marketAddress) return PHOENIX_MARKET_PINS[symbol];
  }
  return undefined;
}

/** Anchor-style 8-byte instruction discriminators matching Rise SDK 0.12.1. */
export const ETERNAL_DISCRIMINANTS = Object.freeze({
  DEPOSIT_FUNDS: Uint8Array.of(202, 39, 52, 211, 53, 20, 250, 88),
  WITHDRAW_FUNDS: Uint8Array.of(241, 36, 29, 111, 208, 31, 104, 217),
  PLACE_MARKET_ORDER: Uint8Array.of(90, 118, 192, 252, 192, 99, 39, 145),
  REGISTER_TRADER: Uint8Array.of(75, 243, 224, 167, 1, 5, 51, 32),
  SET_TRADER_CAPABILITIES_DELEGATED: Uint8Array.of(207, 170, 17, 21, 53, 35, 88, 151),
});

export const EMBER_DISCRIMINANTS = Object.freeze({
  DEPOSIT: Uint8Array.of(242, 35, 198, 137, 82, 225, 242, 182),
  WITHDRAW: Uint8Array.of(183, 18, 70, 156, 148, 109, 161, 34),
});

export const ACCOUNT_DISCRIMINANTS = Object.freeze({
  TRADER: Uint8Array.of(41, 97, 73, 105, 110, 214, 112, 9),
  GLOBAL_CONFIGURATION: Uint8Array.of(37, 146, 212, 210, 47, 136, 111, 20),
  PERP_ASSET_MAP: Uint8Array.of(142, 54, 115, 223, 124, 239, 108, 38),
  ORDERBOOK: Uint8Array.of(65, 1, 40, 241, 166, 14, 86, 188),
  GLOBAL_TRADER_INDEX: Uint8Array.of(145, 92, 169, 6, 5, 144, 1, 205),
  ACTIVE_TRADER_BUFFER: Uint8Array.of(192, 255, 205, 165, 80, 154, 131, 5),
  WITHDRAW_QUEUE_HEADER: Uint8Array.of(125, 59, 94, 108, 171, 16, 43, 228),
});

export const PHOENIX_ORDER_SIDE = Object.freeze({ Bid: 0, Ask: 1 } as const);
export type PhoenixOrderSide = (typeof PHOENIX_ORDER_SIDE)[keyof typeof PHOENIX_ORDER_SIDE];

export const PHOENIX_ORDER_FLAGS = Object.freeze({ None: 0, ReduceOnly: 128 } as const);
export type PhoenixOrderFlag = (typeof PHOENIX_ORDER_FLAGS)[keyof typeof PHOENIX_ORDER_FLAGS];

export const PHOENIX_SELF_TRADE = Object.freeze({ Abort: 0, CancelProvide: 1, DecrementTake: 2 } as const);
export type PhoenixSelfTradeBehavior = (typeof PHOENIX_SELF_TRADE)[keyof typeof PHOENIX_SELF_TRADE];

/** Capability flag bits stored in TraderState.flags (verified against G-X1a and Rise SDK 0.12.1). */
export const TRADER_CAPABILITY = Object.freeze({
  HOT: 1 << 0,
  CAN_PLACE_LIMIT: 1 << 1,
  CAN_PLACE_MARKET: 1 << 2,
  CAN_RISK_INCREASE: 1 << 3,
  CAN_DEPOSIT: 1 << 4,
  CAN_WITHDRAW: 1 << 5,
} as const);

export const REQUIRED_TRADER_CAPABILITY_MASK =
  TRADER_CAPABILITY.CAN_PLACE_MARKET
  | TRADER_CAPABILITY.CAN_RISK_INCREASE
  | TRADER_CAPABILITY.CAN_DEPOSIT
  | TRADER_CAPABILITY.CAN_WITHDRAW;

const ro = (address: Address): KitAccountMeta => ({ address, role: KIT_ACCOUNT_ROLE.READONLY });
const wr = (address: Address): KitAccountMeta => ({ address, role: KIT_ACCOUNT_ROLE.WRITABLE });
const roSigner = (address: Address): KitAccountMeta => ({ address, role: KIT_ACCOUNT_ROLE.READONLY_SIGNER });
const wrSigner = (address: Address): KitAccountMeta => ({ address, role: KIT_ACCOUNT_ROLE.WRITABLE_SIGNER });

function positiveU64(value: bigint, name: string): bigint {
  if (value <= 0n || value > 0xffff_ffff_ffff_ffffn) throw new RangeError(`${name} must be a positive u64`);
  return value;
}

function encodeOptionU64(value: bigint | null): Uint8Array {
  return value === null ? Uint8Array.of(0) : concatBytes([Uint8Array.of(1), writeU64LE(value)]);
}

function requireNonEmptyArenas(list: readonly Address[], label: string): readonly Address[] {
  if (list.length === 0) throw new Error(`${label} must contain at least one arena address`);
  return list;
}

/** Builds the SPL Associated Token Account CreateIdempotent instruction in Kit format. */
export function buildCreateAssociatedTokenAccountKitIx(params: {
  payer: Address;
  owner: Address;
  mint: Address;
  ata?: Address;
  tokenProgram?: Address;
}): KitInstruction {
  const tokenProgram = params.tokenProgram ?? TOKEN_PROGRAM_ID;
  const ata = params.ata ?? associatedTokenAddress(params.owner, params.mint, tokenProgram);
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ID,
    accounts: [
      wrSigner(params.payer),
      wr(ata),
      ro(params.owner),
      ro(params.mint),
      ro(SYSTEM_PROGRAM_ID),
      ro(tokenProgram),
    ],
    data: Uint8Array.of(1),
  };
}

/** Builds the SPL Token Approve instruction in Kit format (used to approve Phoenix tokens to Ember state). */
export function buildSplTokenApproveKitIx(params: {
  owner: Address;
  tokenAccount: Address;
  delegate: Address;
  amount: bigint;
}): KitInstruction {
  positiveU64(params.amount, 'Approval amount');
  return {
    programAddress: TOKEN_PROGRAM_ID,
    accounts: [
      wr(params.tokenAccount),
      ro(params.delegate),
      roSigner(params.owner),
    ],
    data: concatBytes([Uint8Array.of(4), writeU64LE(params.amount)]),
  };
}

/** Builds the EmberDeposit instruction (USDC -> Phoenix canonical token 1:1) in Kit format. */
export function buildEmberDepositKitIx(params: {
  owner: Address;
  amount: bigint;
  usdcMint?: Address;
  canonicalMint?: Address;
  usdcTokenAccount?: Address;
  phoenixTokenAccount?: Address;
  emberState?: Address;
  emberVault?: Address;
}): KitInstruction {
  positiveU64(params.amount, 'Ember deposit amount');
  const usdcMint = params.usdcMint ?? PHOENIX_USDC_MINT;
  const canonicalMint = params.canonicalMint ?? PHOENIX_CANONICAL_MINT;
  const usdcAta = params.usdcTokenAccount ?? associatedTokenAddress(params.owner, usdcMint);
  const phoenixAta = params.phoenixTokenAccount ?? associatedTokenAddress(params.owner, canonicalMint);
  return {
    programAddress: PHOENIX_EMBER_PROGRAM_ID,
    accounts: [
      roSigner(params.owner),
      ro(params.emberState ?? PHOENIX_EMBER_STATE),
      ro(usdcMint),
      wr(canonicalMint),
      wr(usdcAta),
      wr(phoenixAta),
      wr(params.emberVault ?? PHOENIX_EMBER_VAULT),
      ro(TOKEN_PROGRAM_ID),
    ],
    data: concatBytes([EMBER_DISCRIMINANTS.DEPOSIT, writeU64LE(params.amount)]),
  };
}

/**
 * Builds the EmberWithdraw instruction (Phoenix canonical token -> USDC 1:1) in Kit format.
 * Account order matches EmberDeposit (`usdcMint`, `canonicalMint`, `usdcAta`, `phoenixAta`), as proven in G-X1b.
 */
export function buildEmberWithdrawKitIx(params: {
  owner: Address;
  amount: bigint | null;
  usdcMint?: Address;
  canonicalMint?: Address;
  usdcTokenAccount?: Address;
  phoenixTokenAccount?: Address;
  emberState?: Address;
  emberVault?: Address;
}): KitInstruction {
  if (params.amount !== null) positiveU64(params.amount, 'Ember withdraw amount');
  const usdcMint = params.usdcMint ?? PHOENIX_USDC_MINT;
  const canonicalMint = params.canonicalMint ?? PHOENIX_CANONICAL_MINT;
  const usdcAta = params.usdcTokenAccount ?? associatedTokenAddress(params.owner, usdcMint);
  const phoenixAta = params.phoenixTokenAccount ?? associatedTokenAddress(params.owner, canonicalMint);
  const data = params.amount === null
    ? concatBytes([EMBER_DISCRIMINANTS.WITHDRAW, Uint8Array.of(0)])
    : concatBytes([EMBER_DISCRIMINANTS.WITHDRAW, Uint8Array.of(1), writeU64LE(params.amount)]);
  return {
    programAddress: PHOENIX_EMBER_PROGRAM_ID,
    accounts: [
      roSigner(params.owner),
      ro(params.emberState ?? PHOENIX_EMBER_STATE),
      ro(usdcMint),
      wr(canonicalMint),
      wr(usdcAta),
      wr(phoenixAta),
      wr(params.emberVault ?? PHOENIX_EMBER_VAULT),
      ro(TOKEN_PROGRAM_ID),
    ],
    data,
  };
}

/** Builds Eternal DepositFunds in Kit format. */
export function buildDepositFundsKitIx(params: {
  trader: Address;
  traderAccount: Address;
  amount: bigint;
  traderTokenAccount?: Address;
  globalVault?: Address;
  globalTraderIndex: readonly Address[];
  activeTraderBuffer: readonly Address[];
  programAddress?: Address;
  logAuthorityAddress?: Address;
  globalConfigurationAddress?: Address;
}): KitInstruction {
  positiveU64(params.amount, 'DepositFunds amount');
  const program = params.programAddress ?? PHOENIX_ETERNAL_PROGRAM_ID;
  const gti = requireNonEmptyArenas(params.globalTraderIndex, 'globalTraderIndex');
  const atb = requireNonEmptyArenas(params.activeTraderBuffer, 'activeTraderBuffer');
  const tokenAccount = params.traderTokenAccount ?? associatedTokenAddress(params.trader, PHOENIX_CANONICAL_MINT);
  return {
    programAddress: program,
    accounts: [
      ro(program),
      ro(params.logAuthorityAddress ?? PHOENIX_LOG_AUTHORITY),
      wr(params.globalConfigurationAddress ?? PHOENIX_GLOBAL_CONFIG),
      roSigner(params.trader),
      wr(tokenAccount),
      wr(params.traderAccount),
      wr(params.globalVault ?? PHOENIX_GLOBAL_VAULT),
      ro(TOKEN_PROGRAM_ID),
      ...gti.map(wr),
      ...atb.map(wr),
    ],
    data: concatBytes([ETERNAL_DISCRIMINANTS.DEPOSIT_FUNDS, writeU64LE(params.amount)]),
  };
}

/** Builds Eternal WithdrawFunds in Kit format. */
export function buildWithdrawFundsKitIx(params: {
  trader: Address;
  traderAccount: Address;
  amount: bigint;
  destinationTokenAccount?: Address;
  perpAssetMap?: Address;
  globalVault?: Address;
  withdrawQueue?: Address;
  globalTraderIndex: readonly Address[];
  activeTraderBuffer: readonly Address[];
  programAddress?: Address;
  logAuthorityAddress?: Address;
  globalConfigurationAddress?: Address;
}): KitInstruction {
  positiveU64(params.amount, 'WithdrawFunds amount');
  const program = params.programAddress ?? PHOENIX_ETERNAL_PROGRAM_ID;
  const gti = requireNonEmptyArenas(params.globalTraderIndex, 'globalTraderIndex');
  const atb = requireNonEmptyArenas(params.activeTraderBuffer, 'activeTraderBuffer');
  const dest = params.destinationTokenAccount ?? associatedTokenAddress(params.trader, PHOENIX_CANONICAL_MINT);
  return {
    programAddress: program,
    accounts: [
      ro(program),
      ro(params.logAuthorityAddress ?? PHOENIX_LOG_AUTHORITY),
      wr(params.globalConfigurationAddress ?? PHOENIX_GLOBAL_CONFIG),
      roSigner(params.trader),
      wr(params.traderAccount),
      wr(params.perpAssetMap ?? PHOENIX_PERP_ASSET_MAP),
      wr(params.globalVault ?? PHOENIX_GLOBAL_VAULT),
      wr(dest),
      ro(TOKEN_PROGRAM_ID),
      ...gti.map(wr),
      ...atb.map(wr),
      wr(params.withdrawQueue ?? PHOENIX_WITHDRAW_QUEUE),
    ],
    data: concatBytes([ETERNAL_DISCRIMINANTS.WITHDRAW_FUNDS, writeU64LE(params.amount)]),
  };
}

export interface PhoenixMarketOrderPacket {
  readonly side: PhoenixOrderSide;
  readonly priceInTicks: bigint | null;
  readonly numBaseLots: bigint;
  readonly numQuoteLots: bigint | null;
  readonly minBaseLotsToFill: bigint;
  readonly minQuoteLotsToFill: bigint;
  readonly selfTradeBehavior: PhoenixSelfTradeBehavior;
  readonly matchLimit: bigint | null;
  readonly clientOrderId: bigint;
  readonly lastValidSlot: bigint | null;
  readonly orderFlags: PhoenixOrderFlag;
  readonly cancelExisting: boolean;
}

/** Builds Eternal PlaceMarketOrder (ImmediateOrCancel order packet) in Kit format. */
export function buildPlaceMarketOrderKitIx(params: {
  trader: Address;
  traderAccount: Address;
  orderbook: Address;
  splineCollection: Address;
  orderPacket: PhoenixMarketOrderPacket;
  perpAssetMap?: Address;
  globalTraderIndex: readonly Address[];
  activeTraderBuffer: readonly Address[];
  programAddress?: Address;
  logAuthorityAddress?: Address;
  globalConfigurationAddress?: Address;
}): KitInstruction {
  const p = params.orderPacket;
  if (p.side !== 0 && p.side !== 1) throw new RangeError('Invalid order side');
  positiveU64(p.numBaseLots, 'numBaseLots');
  if (p.priceInTicks !== null) positiveU64(p.priceInTicks, 'priceInTicks');
  if (p.numQuoteLots !== null) positiveU64(p.numQuoteLots, 'numQuoteLots');
  if (p.selfTradeBehavior !== 0 && p.selfTradeBehavior !== 1 && p.selfTradeBehavior !== 2) {
    throw new RangeError('Invalid selfTradeBehavior');
  }
  if (p.orderFlags !== 0 && p.orderFlags !== 128) throw new RangeError('Unsupported orderFlags');
  const program = params.programAddress ?? PHOENIX_ETERNAL_PROGRAM_ID;
  const gti = requireNonEmptyArenas(params.globalTraderIndex, 'globalTraderIndex');
  const atb = requireNonEmptyArenas(params.activeTraderBuffer, 'activeTraderBuffer');
  const data = concatBytes([
    ETERNAL_DISCRIMINANTS.PLACE_MARKET_ORDER,
    Uint8Array.of(2), // OrderPacket::ImmediateOrCancel variant tag
    Uint8Array.of(p.side),
    encodeOptionU64(p.priceInTicks),
    writeU64LE(p.numBaseLots),
    encodeOptionU64(p.numQuoteLots),
    writeU64LE(p.minBaseLotsToFill),
    writeU64LE(p.minQuoteLotsToFill),
    Uint8Array.of(p.selfTradeBehavior),
    encodeOptionU64(p.matchLimit),
    writeU128LE(p.clientOrderId),
    encodeOptionU64(p.lastValidSlot),
    Uint8Array.of(p.orderFlags),
    Uint8Array.of(p.cancelExisting ? 1 : 0),
  ]);
  return {
    programAddress: program,
    accounts: [
      ro(program),
      ro(params.logAuthorityAddress ?? PHOENIX_LOG_AUTHORITY),
      wr(params.globalConfigurationAddress ?? PHOENIX_GLOBAL_CONFIG),
      roSigner(params.trader),
      wr(params.traderAccount),
      wr(params.perpAssetMap ?? PHOENIX_PERP_ASSET_MAP),
      ...gti.map(wr),
      ...atb.map(wr),
      wr(params.orderbook),
      wr(params.splineCollection),
    ],
    data,
  };
}

/** Builds Eternal RegisterTrader in Kit format (used for verifying Phoenix onboarding API instructions). */
export function buildRegisterTraderKitIx(params: {
  payer: Address;
  trader: Address;
  traderAccount: Address;
  maxPositions: number;
  traderPreferenceBits?: number;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
  programAddress?: Address;
  logAuthorityAddress?: Address;
  globalConfigurationAddress?: Address;
}): KitInstruction {
  if (!Number.isInteger(params.maxPositions) || params.maxPositions < 1 || params.maxPositions > 128) {
    throw new RangeError('maxPositions must be in 1..128');
  }
  const pdaIndex = params.traderPdaIndex ?? 0;
  const subaccountIndex = params.traderSubaccountIndex ?? 0;
  if (!Number.isInteger(pdaIndex) || pdaIndex < 0 || pdaIndex > 255) throw new RangeError('Invalid traderPdaIndex');
  if (!Number.isInteger(subaccountIndex) || subaccountIndex < 0 || subaccountIndex > 100) {
    throw new RangeError('Invalid traderSubaccountIndex');
  }
  const prefBits = params.traderPreferenceBits ?? 0;
  const program = params.programAddress ?? PHOENIX_ETERNAL_PROGRAM_ID;
  return {
    programAddress: program,
    accounts: [
      ro(program),
      ro(params.logAuthorityAddress ?? PHOENIX_LOG_AUTHORITY),
      ro(params.globalConfigurationAddress ?? PHOENIX_GLOBAL_CONFIG),
      wrSigner(params.payer),
      ro(params.trader),
      wr(params.traderAccount),
      ro(SYSTEM_PROGRAM_ID),
    ],
    data: concatBytes([
      ETERNAL_DISCRIMINANTS.REGISTER_TRADER,
      writeU32LE(params.maxPositions),
      writeU32LE(prefBits),
      Uint8Array.of(pdaIndex, subaccountIndex),
    ]),
  };
}
