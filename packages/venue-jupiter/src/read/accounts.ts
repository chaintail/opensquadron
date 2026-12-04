/** Borsh wire layouts measured against the pinned on-chain IDL. No SDK floats leave this boundary. */
import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address } from '@opensquadron/contracts';
import { DOVES_PROGRAM_ID, JUPITER_POOL, JUPITER_PROGRAM_ID } from '../pins.ts';

const discriminators = {
  Position: [170,188,143,228,122,64,247,208], Custody: [1,184,48,81,93,131,63,145],
  Pool: [241,154,109,4,17,177,109,188], AgPriceFeed: [112,249,139,217,215,208,249,54], PriceFeed: [189,103,252,23,152,35,243,156],
};
function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}
function matches(data: Uint8Array, expected: readonly number[]) {
  return data.length >= expected.length && expected.every((byte, i) => data[i] === byte);
}
class Wire {
  data: Uint8Array;
  offset = 8;
  constructor(a: AccountInfo, kind: keyof typeof discriminators, owner = JUPITER_PROGRAM_ID) {
    this.data = base64Bytes(a.dataB64);
    if (a.owner !== owner || a.executable || !matches(this.data, discriminators[kind]))
      throw new Error(`Invalid ${kind} account: ${a.address}`);
  }
  take(n: number) {
    if (this.offset + n > this.data.length) throw new Error('Truncated account');
    const result = this.data.subarray(this.offset, this.offset + n); this.offset += n; return result;
  }
  u8() { return this.take(1)[0]!; }
  bool() { const n = this.u8(); if (n > 1) throw new Error('Invalid bool'); return n === 1; }
  view(n: number) { const b = this.take(n); return new DataView(b.buffer, b.byteOffset, b.byteLength); }
  u32() { return this.view(4).getUint32(0, true); }
  u64() { return this.view(8).getBigUint64(0, true); }
  i64() { return this.view(8).getBigInt64(0, true); }
  u128() { const b = this.view(16); return b.getBigUint64(0, true) + (b.getBigUint64(8, true) << 64n); }
  key() { return new PublicKey(this.take(32)).toBase58(); }
  funding() { return { cumulativeInterestRate: this.u128(), lastUpdate: this.i64(), hourlyFundingDbps: this.u64() }; }
}
export function decodePosition(a: AccountInfo) {
  const r = new Wire(a, 'Position');
  const owner = r.key(), pool = r.key(), custody = r.key(), collateralCustody = r.key();
  const openTime = r.i64(), updateTime = r.i64(), side = r.u8();
  if (pool !== JUPITER_POOL || side < 1 || side > 2) throw new Error('Invalid position pool or side');
  const value = { owner, pool, custody, collateralCustody, openTime, updateTime,
    side: side === 1 ? 'long' as const : 'short' as const, price: r.u64(), sizeUsd: r.u64(),
    collateralUsd: r.u64(), realisedPnlUsd: r.i64(), cumulativeInterestSnapshot: r.u128(), lockedAmount: r.u64(), bump: r.u8() };
  const [pda, bump] = positionPda(owner, custody, collateralCustody, value.side);
  if (pda !== a.address || bump !== value.bump) throw new Error('Position PDA mismatch');
  return value;
}
export type Position = ReturnType<typeof decodePosition>;
export function decodeCustody(a: AccountInfo) {
  const r = new Wire(a, 'Custody');
  const pool = r.key(), mint = r.key(), tokenAccount = r.key(), decimals = r.u8(), isStable = r.bool();
  if (pool !== JUPITER_POOL || decimals > 18) throw new Error('Invalid custody pool or decimals');
  const oracleAccount = r.key(), oracleType = r.u8(); r.u64(); const maxPriceAgeSec = r.u32();
  const pricing = { tradeImpactFeeScalar: r.u64(), buffer: r.u64(), swapSpread: r.u64(),
    maxLeverage: r.u64(), maxGlobalLongSizes: r.u64(), maxGlobalShortSizes: r.u64() };
  const permissions = { swap: r.bool(), addLiquidity: r.bool(), removeLiquidity: r.bool(),
    increase: r.bool(), decrease: r.bool(), collateralWithdrawal: r.bool(), liquidate: r.bool() };
  const targetRatioBps = r.u64();
  const assets = { feesReserves: r.u64(), owned: r.u64(), locked: r.u64(), guaranteedUsd: r.u64(),
    globalShortSizes: r.u64(), globalShortAveragePrices: r.u64() };
  const fundingRateState = r.funding(), bump = r.u8(), tokenAccountBump = r.u8();
  const increasePositionBps = r.u64(), decreasePositionBps = r.u64(), maxPositionSizeUsd = r.u64(), dovesOracle = r.key();
  const jumpRateState = { minRateBps: r.u64(), maxRateBps: r.u64(), targetRateBps: r.u64(), targetUtilizationRate: r.u64() };
  const dovesAgOracle = r.key();
  const openInterest = Array.from({ length: 60 }, () => r.i64());
  const lastUpdated = r.i64(), feeFactor = r.u64();
  // f32 is an exponent setting, never an amount or price; reject unsupported fractional curves when used.
  const exponent = r.view(4).getFloat32(0, true);
  const priceImpactBuffer = { openInterest, lastUpdated, feeFactor, exponent,
    deltaImbalanceThresholdDecimal: r.u64(), maxFeeBps: r.u64() };
  r.take(40); // BorrowLendParams
  const borrowsFundingRateState = r.funding(), debt = r.u128(), borrowLendInterestsAccured = r.u128();
  const borrowLimitInTokenAmount = r.u64(), minInterestFeeBps = r.u64(), minInterestFeeGracePeriodSeconds = r.u64();
  return { address: a.address, pool, mint, tokenAccount, decimals, isStable, oracleAccount, oracleType, maxPriceAgeSec,
    pricing, permissions, targetRatioBps, assets, fundingRateState, bump, tokenAccountBump, increasePositionBps,
    decreasePositionBps, maxPositionSizeUsd, dovesOracle, jumpRateState, dovesAgOracle, priceImpactBuffer,
    borrowsFundingRateState, debt, borrowLendInterestsAccured, borrowLimitInTokenAmount,
    minInterestFeeBps, minInterestFeeGracePeriodSeconds };
}
export type Custody = ReturnType<typeof decodeCustody>;
export function decodePool(a: AccountInfo) {
  if (a.address !== JUPITER_POOL) throw new Error('Pool pin mismatch');
  const r = new Wire(a, 'Pool');
  const name = new TextDecoder().decode(r.take(r.u32()));
  const n = r.u32(); if (n > 32) throw new Error('Invalid custody count');
  const custodies = Array.from({ length: n }, () => r.key());
  const aumUsd = r.u128(); r.take(40); // Limit
  const fees = Array.from({ length: 9 }, () => r.u64());
  r.take(24); // PoolApr
  return { name, custodies, aumUsd, liquidationRewardBps: fees[7]!, maxRequestExecutionSec: r.i64() };
}
export function decodePrice(a: AccountInfo) {
  const aggregate = matches(base64Bytes(a.dataB64), discriminators.AgPriceFeed);
  const r = new Wire(a, aggregate ? 'AgPriceFeed' : 'PriceFeed', DOVES_PROGRAM_ID);
  const mint = aggregate ? r.key() : undefined; r.take(aggregate ? 128 : 65);
  const price = r.u64(), expo = r.view(1).getInt8(0), timestamp = r.i64();
  const maxPriceAgeSec = aggregate ? r.u32() : undefined;
  if (aggregate) r.take(12);
  r.u8();
  if (price === 0n || expo < -18 || expo > 6) throw new Error('Invalid oracle price');
  return { price, expo, timestamp, mint, maxPriceAgeSec };
}
export function positionPda(owner: Address, custody: Address, collateral: Address, side: 'long' | 'short'): [Address, number] {
  const [key, bump] = PublicKey.findProgramAddressSync([new TextEncoder().encode('position'), new PublicKey(owner).toBytes(),
    new PublicKey(JUPITER_POOL).toBytes(), new PublicKey(custody).toBytes(), new PublicKey(collateral).toBytes(),
    Uint8Array.of(side === 'long' ? 1 : 2)], new PublicKey(JUPITER_PROGRAM_ID));
  return [key.toBase58(), bump];
}
