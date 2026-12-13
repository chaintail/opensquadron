import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, Exact, PerpPosition, PerpSymbol } from '@opensquadron/contracts';
import { TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import { calculateLeverage, divide } from '@opensquadron/risk';
import {
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import { ASSET_MAP_SIZE } from '../read/chain.ts';
import { scaled, ticksToUsd } from '../read/exact.ts';
import { bytesEqual, decodeBase64Strict, readI56LE, readI64LE, readU64LE, viewOf } from './bytes.ts';
import { ACCOUNT_DISCRIMINANTS, PHOENIX_WITHDRAW_QUEUE, TRADER_CAPABILITY, phoenixArenaAddress } from './wire.ts';

const BPS = 10_000n;
const MAX_HAWKEYE_LIQUIDATION_TICKS = 0xffff_ffffn;

const ASSET_MAP_HEADER = 32;
const ASSET_MAP_SLOT_TABLE = 16;
const ASSET_MAP_SLOTS = 1024;
const ASSET_MAP_KEY = 16;
const ASSET_MAP_VALUE = 1568;
const ASSET_MAP_STRIDE = ASSET_MAP_KEY + ASSET_MAP_VALUE;
const ASSET_MAP_FIRST = ASSET_MAP_HEADER + ASSET_MAP_SLOT_TABLE;
const SLOT_PRICE_SLOT = 16;
const SLOT_PRICE_TICKS = 24;
const SLOT_STATIC = 904;
const SLOT_RISK = 1016;
const SLOT_FUNDING = 1280;
const SLOT_OI = 1424;
const SLOT_TOMBSTONE = 1450;
const SLOT_VARIANT = 1567;

const TRADER_HEADER_LEN = 240;
const TRADER_ENTRY_LEN = 40;
const POSITION_ENTRY_BOUND = 0xff00_0000n;
const POSITION_ENTRY_MASK = 0xffff_ffffn;
const LOCKED_DEPOSIT_INDEX = 0xffff_0001n;

const GC_MIN_LEN = 520;
const ARENA_HEADER_MIN_LEN = 96;
const ORDERBOOK_HEADER_MIN_LEN = 120;

const EXCHANGE_INITIALIZED_FLAG = 1 << 7;
const EXCHANGE_ACTIVE_FLAG = 1 << 0;
const EXCHANGE_MAINTENANCE_FLAG = 1 << 2;

function requireBytes(account: AccountInfo, owner: Address, minLen: number, label: string): Uint8Array {
  if (account.owner !== owner) throw new Error(`${label}: unexpected owner ${account.owner}`);
  if (account.executable) throw new Error(`${label}: account must not be executable`);
  const data = decodeBase64Strict(account.dataB64);
  if (data === null || data.length < minLen) throw new Error(`${label}: invalid or truncated account data`);
  return data;
}

function requireDiscriminator(data: Uint8Array, expected: Uint8Array, label: string): void {
  if (!bytesEqual(data.subarray(0, 8), expected)) throw new Error(`${label}: discriminator mismatch`);
}

function pubkeyAt(data: Uint8Array, offset: number): Address {
  return new PublicKey(data.subarray(offset, offset + 32)).toBase58();
}

export interface DecodedGlobalConfiguration {
  readonly accountKey: Address;
  readonly canonicalTokenMintKey: Address;
  readonly globalVaultKey: Address;
  readonly perpAssetMapKey: Address;
  readonly globalTraderIndexHeaderKey: Address;
  readonly activeTraderBufferHeaderKey: Address;
  readonly withdrawQueueKey: Address;
  readonly exchangeStatus: number;
  readonly exchangeActive: boolean;
  readonly quoteDecimals: number;
  readonly withdrawalMarginFactorBps: number;
  readonly depositCooldownPeriodInSlots: bigint;
  readonly slot: number;
}

export function decodeGlobalConfiguration(account: AccountInfo): DecodedGlobalConfiguration {
  if (account.address !== PHOENIX_GLOBAL_CONFIG) throw new Error('GlobalConfiguration: unexpected address');
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, GC_MIN_LEN, 'GlobalConfiguration');
  requireDiscriminator(data, ACCOUNT_DISCRIMINANTS.GLOBAL_CONFIGURATION, 'GlobalConfiguration');
  const view = viewOf(data);
  const exchangeStatus = data[504]!;
  const exchangeActive =
    (exchangeStatus & EXCHANGE_INITIALIZED_FLAG) !== 0
    && (exchangeStatus & EXCHANGE_ACTIVE_FLAG) !== 0
    && (exchangeStatus & EXCHANGE_MAINTENANCE_FLAG) === 0;
  return {
    accountKey: pubkeyAt(data, 8),
    canonicalTokenMintKey: pubkeyAt(data, 296),
    globalVaultKey: pubkeyAt(data, 328),
    perpAssetMapKey: pubkeyAt(data, 360),
    globalTraderIndexHeaderKey: pubkeyAt(data, 392),
    activeTraderBufferHeaderKey: pubkeyAt(data, 424),
    withdrawQueueKey: pubkeyAt(data, 472),
    exchangeStatus,
    exchangeActive,
    quoteDecimals: data[505]!,
    withdrawalMarginFactorBps: view.getUint16(506, true),
    depositCooldownPeriodInSlots: readU64LE(data, 512),
    slot: account.slot,
  };
}

export interface DecodedArenaHeader {
  readonly headerAddress: Address;
  readonly numArenas: number;
  readonly numActiveArenas: number;
  readonly addresses: Address[];
}

export function decodeArenaHeader(account: AccountInfo, kind: 'gti' | 'atb'): DecodedArenaHeader {
  const label = kind === 'gti' ? 'GlobalTraderIndex' : 'ActiveTraderBuffer';
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, ARENA_HEADER_MIN_LEN, label);
  requireDiscriminator(
    data,
    kind === 'gti' ? ACCOUNT_DISCRIMINANTS.GLOBAL_TRADER_INDEX : ACCOUNT_DISCRIMINANTS.ACTIVE_TRADER_BUFFER,
    label,
  );
  const view = viewOf(data);
  const numArenas = view.getUint16(52, true);
  const numActiveArenas = view.getUint16(54, true);
  if (numArenas < 1 || numActiveArenas > numArenas) throw new Error(`${label}: invalid arena counts`);
  const extraCount = Math.max(0, Math.min(numArenas, numActiveArenas) - 1);
  const addresses: Address[] = [account.address];
  for (let i = 1; i <= extraCount; i++) {
    addresses.push(phoenixArenaAddress(kind, i));
  }
  return { headerAddress: account.address, numArenas, numActiveArenas, addresses };
}

export interface DecodedTraderPosition {
  readonly assetId: number;
  readonly baseLotPosition: bigint;
  readonly virtualQuoteLotPosition: bigint;
  readonly cumulativeFundingSnapshot: bigint;
  readonly positionSequenceNumber: number;
  readonly accumulatedFundingForActivePosition: bigint;
}

export interface DecodedTrader {
  readonly address: Address;
  readonly key: Address;
  readonly authority: Address;
  readonly positionAuthority: Address;
  readonly fundingKey: Address;
  readonly quoteLotCollateral: bigint;
  readonly capabilityFlags: number;
  readonly maxPositions: number;
  readonly traderPreferenceBits: number;
  readonly traderPdaIndex: number;
  readonly traderSubaccountIndex: number;
  readonly lastDepositSlot: bigint;
  readonly positions: DecodedTraderPosition[];
  readonly lockedDepositQuoteLots: bigint;
  readonly slot: number;
}

export function decodeTrader(account: AccountInfo): DecodedTrader {
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, TRADER_HEADER_LEN, 'Trader');
  requireDiscriminator(data, ACCOUNT_DISCRIMINANTS.TRADER, 'Trader');
  const view = viewOf(data);
  const len = readU64LE(data, 224);
  const capacity = readU64LE(data, 232);
  if (len > capacity || len > 1024n || TRADER_HEADER_LEN + Number(len) * TRADER_ENTRY_LEN > data.length) {
    throw new Error('Trader: position map bounds exceed account data');
  }
  const positions: DecodedTraderPosition[] = [];
  let lockedDepositQuoteLots = 0n;
  for (let i = 0; i < Number(len); i++) {
    const base = TRADER_HEADER_LEN + i * TRADER_ENTRY_LEN;
    const rawKey = readU64LE(data, base);
    const assetIndex = rawKey & POSITION_ENTRY_MASK;
    if (assetIndex < POSITION_ENTRY_BOUND) {
      positions.push({
        assetId: Number(assetIndex),
        baseLotPosition: readI64LE(data, base + 8),
        virtualQuoteLotPosition: readI64LE(data, base + 16),
        cumulativeFundingSnapshot: readI64LE(data, base + 24),
        positionSequenceNumber: data[base + 32]!,
        accumulatedFundingForActivePosition: readI56LE(data, base + 33),
      });
    } else if (assetIndex === LOCKED_DEPOSIT_INDEX) {
      const locked = readU64LE(data, base + 8);
      const consumed = readU64LE(data, base + 16);
      lockedDepositQuoteLots = locked > consumed ? locked - consumed : 0n;
    }
  }
  return {
    address: account.address,
    key: pubkeyAt(data, 24),
    authority: pubkeyAt(data, 56),
    positionAuthority: pubkeyAt(data, 120),
    fundingKey: pubkeyAt(data, 156),
    quoteLotCollateral: readI64LE(data, 88),
    capabilityFlags: view.getUint32(96, true),
    maxPositions: view.getUint32(112, true),
    traderPreferenceBits: view.getUint32(116, true),
    traderPdaIndex: data[154]!,
    traderSubaccountIndex: data[155]!,
    lastDepositSlot: readU64LE(data, 192),
    positions,
    lockedDepositQuoteLots,
    slot: account.slot,
  };
}

/** Rise 0.12.1 Trader. A cold account has no entries in the active trader buffer.
 * Do not approximate its off-account orders when HOT is set. Conditional orders
 * and splines live outside the positions array, and unknown entries are not cash. */
export function requireFlatTrader(account: AccountInfo, trader: DecodedTrader): void {
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, TRADER_HEADER_LEN, 'Trader');
  if (trader.lockedDepositQuoteLots > 0n) throw new Error('Phoenix margin is locked. Refresh after the lock ends.');
  if ((trader.capabilityFlags & TRADER_CAPABILITY.HOT) || viewOf(data).getUint16(152, true) ||
      data.subarray(200, 224).some(Boolean)) {
    throw new Error('Check active and conditional orders on Phoenix before returning margin.');
  }
  if (trader.capabilityFlags & ~Object.values(TRADER_CAPABILITY).reduce((a, b) => a | b, 0)) {
    throw new Error('Phoenix reported an unsupported trader state.');
  }
  if (readU64LE(data, 224) !== 0n) {
    throw new Error('Close all positions and clear other collateral or pending entries on Phoenix first.');
  }
}

/** Rise 0.12.1 WithdrawQueueHeader. Read the current budget without predicting
 * future replenishment. A global queue is not evidence of an individual return. */
export function readWithdrawQueue(account: AccountInfo) {
  if (account.address !== PHOENIX_WITHDRAW_QUEUE) throw new Error('Unexpected Phoenix withdrawal queue.');
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, 120, 'WithdrawQueue');
  requireDiscriminator(data, ACCOUNT_DISCRIMINANTS.WITHDRAW_QUEUE_HEADER, 'WithdrawQueue');
  const remaining = readU64LE(data, 32);
  if (remaining > readU64LE(data, 24) || readU64LE(data, 48) > BigInt(account.slot) ||
      readU64LE(data, 16) > BigInt(account.slot)) throw new Error('Invalid Phoenix withdrawal queue state.');
  return { remaining, queued: readU64LE(data, 56), withdrawalFee: readU64LE(data, 64), enqueuingFee: readU64LE(data, 72) };
}

export interface DecodedOrderbookHeader {
  readonly address: Address;
  readonly marketStatus: number;
  readonly baseLotsDecimals: number;
  readonly assetId: number;
  readonly symbol: string;
  readonly tickSize: bigint;
  readonly defaultTakerFeeMicro: number;
  readonly defaultMakerFeeMicro: number;
  readonly slot: number;
}

export function decodeOrderbookHeader(account: AccountInfo): DecodedOrderbookHeader {
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, ORDERBOOK_HEADER_MIN_LEN, 'OrderbookHeader');
  requireDiscriminator(data, ACCOUNT_DISCRIMINANTS.ORDERBOOK, 'OrderbookHeader');
  const view = viewOf(data);
  const symBytes = data.subarray(40, 56);
  const end = symBytes.indexOf(0);
  const symbol = String.fromCharCode(...symBytes.subarray(0, end < 0 ? 16 : end));
  return {
    address: account.address,
    marketStatus: data[8]!,
    baseLotsDecimals: view.getInt8(9),
    assetId: view.getUint32(32, true),
    symbol,
    tickSize: readU64LE(data, 56),
    defaultTakerFeeMicro: view.getUint32(96, true),
    defaultMakerFeeMicro: view.getInt32(100, true),
    slot: account.slot,
  };
}

export interface PhoenixLeverageTier {
  readonly upperBoundSize: bigint;
  readonly maxLeverage: bigint;
  readonly limitOrderRiskFactorBps: bigint;
}

export interface ChainPerpMarketRisk {
  readonly symbol: string;
  readonly marketAccount: Address;
  readonly assetId: number;
  readonly tickSize: bigint;
  readonly baseLotDecimals: number;
  readonly markTicks: bigint;
  readonly markSlot: bigint;
  readonly markPrice: Exact;
  readonly cumulativeFundingRate: bigint;
  readonly fundingIntervalSeconds: bigint;
  readonly fundingPeriodSeconds: bigint;
  readonly maxFundingRate: bigint;
  readonly openInterestBaseLots: bigint;
  readonly openInterestCapBaseLots: bigint;
  readonly leverageTiers: readonly PhoenixLeverageTier[];
  readonly upnlRiskFactorBps: bigint;
  readonly maintenanceMarginFactorBps: bigint;
  readonly isolatedOnly: boolean;
}

export interface ChainPerpAssetMapFull {
  readonly address: Address;
  readonly slot: number;
  readonly bySymbol: ReadonlyMap<string, ChainPerpMarketRisk>;
  readonly byAssetId: ReadonlyMap<number, ChainPerpMarketRisk>;
}

/** Decodes the perp asset map including leverage tiers and maintenance risk factors from chain bytes only. */
export function decodePerpAssetMapFull(account: AccountInfo): ChainPerpAssetMapFull {
  if (account.address !== PHOENIX_PERP_ASSET_MAP) throw new Error('PerpAssetMap: unexpected account address');
  const data = requireBytes(account, PHOENIX_ETERNAL_PROGRAM_ID, ASSET_MAP_SIZE, 'PerpAssetMap');
  if (data.length !== ASSET_MAP_SIZE) throw new Error(`PerpAssetMap: expected ${ASSET_MAP_SIZE} bytes`);
  requireDiscriminator(data, ACCOUNT_DISCRIMINANTS.PERP_ASSET_MAP, 'PerpAssetMap');
  const view = viewOf(data);
  const used = view.getUint32(ASSET_MAP_HEADER, true);
  if (used > ASSET_MAP_SLOTS) throw new Error('PerpAssetMap: slot count out of range');
  const bySymbol = new Map<string, ChainPerpMarketRisk>();
  const byAssetId = new Map<number, ChainPerpMarketRisk>();
  for (let i = 0; i < used; i++) {
    const at = ASSET_MAP_FIRST + i * ASSET_MAP_STRIDE;
    const value = at + ASSET_MAP_KEY;
    if (data[value + SLOT_VARIANT] !== 0 || data[value + SLOT_TOMBSTONE] !== 0) continue;
    const key = data.subarray(at, at + ASSET_MAP_KEY);
    const end = key.indexOf(0);
    const symbol = String.fromCharCode(...key.subarray(0, end < 0 ? ASSET_MAP_KEY : end));
    if (!/^[A-Za-z0-9._-]{1,16}$/.test(symbol)) continue;
    const tickSize = readU64LE(data, value + SLOT_STATIC + 32);
    const baseLotDecimals = view.getInt8(value + SLOT_STATIC + 42);
    const assetId = view.getUint16(value + SLOT_STATIC + 40, true) + (view.getUint16(value + SLOT_STATIC + 44, true) << 16);
    const markTicks = readU64LE(data, value + SLOT_PRICE_TICKS);
    const leverageTiers: PhoenixLeverageTier[] = [];
    for (let t = 0; t < 4; t++) {
      const off = value + SLOT_RISK + t * 24;
      leverageTiers.push({
        upperBoundSize: readU64LE(data, off),
        maxLeverage: readU64LE(data, off + 8),
        limitOrderRiskFactorBps: readU64LE(data, off + 16),
      });
    }
    const entry: ChainPerpMarketRisk = {
      symbol,
      marketAccount: pubkeyAt(data, value + SLOT_STATIC),
      assetId,
      tickSize,
      baseLotDecimals,
      markTicks,
      markSlot: readU64LE(data, value + SLOT_PRICE_SLOT),
      markPrice: ticksToUsd(markTicks, tickSize, baseLotDecimals),
      cumulativeFundingRate: readI64LE(data, value + SLOT_FUNDING + 32),
      fundingIntervalSeconds: readU64LE(data, value + SLOT_FUNDING + 56),
      fundingPeriodSeconds: readU64LE(data, value + SLOT_FUNDING + 64),
      maxFundingRate: readI64LE(data, value + SLOT_FUNDING + 72),
      openInterestBaseLots: readU64LE(data, value + SLOT_OI),
      openInterestCapBaseLots: readU64LE(data, value + SLOT_OI + 8),
      leverageTiers,
      upnlRiskFactorBps: readU64LE(data, value + SLOT_RISK + 96),
      maintenanceMarginFactorBps: BigInt(view.getUint16(value + SLOT_RISK + 176, true)),
      isolatedOnly: data[value + SLOT_RISK + 192] !== 0,
    };
    bySymbol.set(symbol, entry);
    byAssetId.set(assetId, entry);
  }
  return { address: account.address, slot: account.slot, bySymbol, byAssetId };
}

export interface DecodedSplTokenAccount {
  readonly mint: Address;
  readonly owner: Address;
  readonly amount: bigint;
  readonly delegate: Address | null;
  readonly delegatedAmount: bigint;
  readonly initialized: boolean;
}

export function decodeSplTokenAccount(account: AccountInfo): DecodedSplTokenAccount {
  const data = requireBytes(account, TOKEN_PROGRAM_ID, 165, 'SplTokenAccount');
  if (data.length !== 165) throw new Error('SplTokenAccount: expected 165 bytes');
  const view = viewOf(data);
  const hasDelegate = view.getUint32(72, true) === 1;
  return {
    mint: pubkeyAt(data, 0),
    owner: pubkeyAt(data, 32),
    amount: readU64LE(data, 64),
    delegate: hasDelegate ? pubkeyAt(data, 76) : null,
    delegatedAmount: hasDelegate ? readU64LE(data, 121) : 0n,
    initialized: data[108] === 1,
  };
}

export function checkReturnToken(account: AccountInfo, address: Address, vault: Address, mint: Address): bigint {
  const token = decodeSplTokenAccount(account);
  const data = requireBytes(account, TOKEN_PROGRAM_ID, 165, 'SplTokenAccount');
  const v = viewOf(data);
  if (account.address !== address || token.mint !== mint || !token.initialized || token.owner !== vault ||
      v.getUint32(109, true) || v.getUint32(129, true)) {
    throw new Error('The receiving token account is not the expected active vault account.');
  }
  // Check option tags as well as the raw allowance. An exhausted SPL approval
  // clears the delegate option and delegated amount, not necessarily its bytes.
  if (v.getUint32(72, true) || readU64LE(data, 121) !== 0n) {
    throw new Error('A token approval is still present. Check account delegates before returning margin.');
  }
  return token.amount;
}

// ---- Exact BigInt Phoenix margin and liquidation calculations (matching Rise SDK margin/math + margin/liquidation) ----

export function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function divCeil(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('Division by non-positive denominator');
  if (numerator === 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

export function applyBps(value: bigint, bps: bigint): bigint {
  return (value * bps) / BPS;
}

export function applyBpsCeil(value: bigint, bps: bigint): bigint {
  return divCeil(value * bps, BPS);
}

/** Exact integer interpolation matching Rise SDK `getLeverageConstant` without floating point. */
export function getPhoenixLeverageConstant(tiers: readonly PhoenixLeverageTier[], absPositionBaseLots: bigint): bigint {
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]!;
    if (absPositionBaseLots <= tier.upperBoundSize) {
      if (i === 0) return tier.maxLeverage > 0n ? tier.maxLeverage : 1n;
      const prev = tiers[i - 1]!;
      if (prev.upperBoundSize === tier.upperBoundSize || prev.maxLeverage === tier.maxLeverage) {
        return prev.maxLeverage > 0n ? prev.maxLeverage : 1n;
      }
      const xRange = tier.upperBoundSize - prev.upperBoundSize;
      if (xRange <= 0n) return prev.maxLeverage > 0n ? prev.maxLeverage : 1n;
      const xOffset = absPositionBaseLots - prev.upperBoundSize;
      const yDiff = tier.maxLeverage - prev.maxLeverage;
      const interp = prev.maxLeverage + (xOffset * yDiff) / xRange;
      return interp > 0n ? interp : 1n;
    }
  }
  return 1n;
}

export function positionMaintenanceMarginQuoteLots(
  absBaseLots: bigint,
  ticks: bigint,
  market: Pick<ChainPerpMarketRisk, 'tickSize' | 'leverageTiers' | 'maintenanceMarginFactorBps'>,
): bigint {
  if (absBaseLots === 0n) return 0n;
  const notionalQuoteLots = absBaseLots * ticks * market.tickSize;
  const leverage = getPhoenixLeverageConstant(market.leverageTiers, absBaseLots);
  const initialMargin = divCeil(notionalQuoteLots, leverage);
  return applyBps(initialMargin, market.maintenanceMarginFactorBps);
}

export function positionInitialMarginQuoteLots(
  absBaseLots: bigint,
  ticks: bigint,
  market: Pick<ChainPerpMarketRisk, 'tickSize' | 'leverageTiers'>,
): bigint {
  if (absBaseLots === 0n) return 0n;
  const notionalQuoteLots = absBaseLots * ticks * market.tickSize;
  const leverage = getPhoenixLeverageConstant(market.leverageTiers, absBaseLots);
  return divCeil(notionalQuoteLots, leverage);
}

/** Exact integer binary search for Phoenix liquidation price in ticks (zero floats). */
export function solvePhoenixLiquidationTicks(params: {
  baseLotPosition: bigint;
  virtualQuoteLotPosition: bigint;
  collateralQuoteLots: bigint;
  unsettledFundingQuoteLots: bigint;
  otherDiscountedUpnlQuoteLots: bigint;
  otherMaintenanceMarginQuoteLots: bigint;
  market: Pick<ChainPerpMarketRisk, 'markTicks' | 'tickSize' | 'leverageTiers' | 'upnlRiskFactorBps' | 'maintenanceMarginFactorBps'>;
}): bigint | null {
  const { baseLotPosition, virtualQuoteLotPosition, market } = params;
  if (baseLotPosition === 0n || market.markTicks <= 0n) return null;
  const absLots = absBigInt(baseLotPosition);
  const liquidatableAt = (ticks: bigint): boolean => {
    const rawPnl = virtualQuoteLotPosition + baseLotPosition * ticks * market.tickSize;
    const discountedPnl = rawPnl > 0n ? applyBpsCeil(rawPnl, market.upnlRiskFactorBps) : rawPnl;
    const effective =
      params.collateralQuoteLots
      + params.unsettledFundingQuoteLots
      + params.otherDiscountedUpnlQuoteLots
      + discountedPnl;
    if (effective < 0n) return true;
    const maint = params.otherMaintenanceMarginQuoteLots + positionMaintenanceMarginQuoteLots(absLots, ticks, market);
    return effective < maint;
  };
  if (liquidatableAt(market.markTicks)) return market.markTicks;
  if (baseLotPosition > 0n) {
    if (!liquidatableAt(0n)) return null;
    let low = 0n;
    let high = market.markTicks;
    while (low + 1n < high) {
      const mid = low + (high - low) / 2n;
      if (liquidatableAt(mid)) low = mid;
      else high = mid;
    }
    return low;
  }
  if (!liquidatableAt(MAX_HAWKEYE_LIQUIDATION_TICKS)) return null;
  let low = market.markTicks;
  let high = MAX_HAWKEYE_LIQUIDATION_TICKS;
  while (low + 1n < high) {
    const mid = low + (high - low) / 2n;
    if (liquidatableAt(mid)) high = mid;
    else low = mid;
  }
  return high;
}

/** Projects decoded on-chain Trader + PerpAssetMap (+ optional taker fee micro per symbol) into contract `PerpPosition[]`. */
export function buildPositionsFromChain(
  trader: DecodedTrader,
  assetMap: ChainPerpAssetMapFull,
  takerFeeMicroBySymbol?: ReadonlyMap<string, number>,
): PerpPosition[] {
  const active = trader.positions.filter((p) => p.baseLotPosition !== 0n);
  if (active.length === 0) return [];

  // Precompute cross-margin portfolio totals so multi-position accounts reflect accurate equity, health and liquidation.
  const perPosition = active.map((pos) => {
    const market = assetMap.byAssetId.get(pos.assetId);
    if (!market) throw new Error(`PerpAssetMap missing asset id ${pos.assetId}`);
    if (market.markTicks <= 0n) throw new Error(`PerpAssetMap mark price is zero for ${market.symbol}`);
    const absLots = absBigInt(pos.baseLotPosition);
    const notionalQuoteLots = absLots * market.markTicks * market.tickSize;
    const unrealizedPnlQuoteLots = pos.virtualQuoteLotPosition + pos.baseLotPosition * market.markTicks * market.tickSize;
    const discountedUpnlQuoteLots =
      unrealizedPnlQuoteLots > 0n ? applyBpsCeil(unrealizedPnlQuoteLots, market.upnlRiskFactorBps) : unrealizedPnlQuoteLots;
    // On-chain formula: -(cumulativeFundingRate - snapshot) * baseLotPosition
    const unsettledFundingQuoteLots = -(market.cumulativeFundingRate - pos.cumulativeFundingSnapshot) * pos.baseLotPosition;
    const maintenanceMarginQuoteLots = positionMaintenanceMarginQuoteLots(absLots, market.markTicks, market);
    return {
      pos,
      market,
      absLots,
      notionalQuoteLots,
      unrealizedPnlQuoteLots,
      discountedUpnlQuoteLots,
      unsettledFundingQuoteLots,
      maintenanceMarginQuoteLots,
    };
  });

  const totalDiscountedUpnl = perPosition.reduce((s, x) => s + x.discountedUpnlQuoteLots, 0n);
  const totalUnsettledFunding = perPosition.reduce((s, x) => s + x.unsettledFundingQuoteLots, 0n);
  const totalMaintenance = perPosition.reduce((s, x) => s + x.maintenanceMarginQuoteLots, 0n);
  const totalUnrealizedPnl = perPosition.reduce((s, x) => s + x.unrealizedPnlQuoteLots, 0n);
  const effectiveCollateral = trader.quoteLotCollateral + totalDiscountedUpnl + totalUnsettledFunding;
  const accountEquityQuoteLots = trader.quoteLotCollateral + totalUnrealizedPnl + totalUnsettledFunding;

  return perPosition.map((item): PerpPosition => {
    const { pos, market, absLots } = item;
    const side = pos.baseLotPosition > 0n ? 'long' : 'short';
    const sizeBase = scaled(absLots, market.baseLotDecimals);
    const notionalUsd = scaled(item.notionalQuoteLots, 6);
    const entryQuoteUsd = scaled(absBigInt(pos.virtualQuoteLotPosition), 6);
    const entryPrice = divide(entryQuoteUsd, sizeBase, { places: 6, rounding: 'halfEven' });
    const collateralUsd = scaled(trader.quoteLotCollateral, 6);
    const unrealizedPnlUsd = scaled(item.unrealizedPnlQuoteLots, 6);
    const accruedFeesUsd = scaled(-item.unsettledFundingQuoteLots, 6);
    const equityUsd = scaled(accountEquityQuoteLots, 6);

    const liqTicks = solvePhoenixLiquidationTicks({
      baseLotPosition: pos.baseLotPosition,
      virtualQuoteLotPosition: pos.virtualQuoteLotPosition,
      collateralQuoteLots: trader.quoteLotCollateral,
      unsettledFundingQuoteLots: totalUnsettledFunding,
      otherDiscountedUpnlQuoteLots: totalDiscountedUpnl - item.discountedUpnlQuoteLots,
      otherMaintenanceMarginQuoteLots: totalMaintenance - item.maintenanceMarginQuoteLots,
      market,
    });
    const liquidationPrice = liqTicks === null ? '0' : ticksToUsd(liqTicks, market.tickSize, market.baseLotDecimals);
    const leverage = accountEquityQuoteLots > 0n
      ? calculateLeverage(notionalUsd, equityUsd, { places: 6, rounding: 'ceil' })
      : '0';
    const healthQuote = totalMaintenance > 0n && effectiveCollateral > 0n
      ? (effectiveCollateral * 1_000_000n) / totalMaintenance
      : 0n;
    const health = scaled(healthQuote, 6);

    const takerFeeMicro = takerFeeMicroBySymbol?.get(market.symbol);
    const closeFeeUsd = takerFeeMicro !== undefined
      ? scaled(divCeil(item.notionalQuoteLots * BigInt(takerFeeMicro), 1_000_000n), 6)
      : undefined;

    return {
      venue: 'phoenix',
      symbol: market.symbol as PerpSymbol | string,
      side,
      account: trader.address,
      owner: trader.authority,
      sizeBase,
      notionalUsd,
      entryPrice,
      markPrice: market.markPrice,
      collateralUsd,
      unrealizedPnlUsd,
      liquidationPrice,
      leverage,
      health,
      collateralMint: PHOENIX_USDC_MINT,
      accruedFeesUsd,
      ...(closeFeeUsd !== undefined ? { closeFeeUsd } : {}),
      equityUsd,
    };
  });
}
