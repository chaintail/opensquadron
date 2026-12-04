import type { AccountInfo, Address, Exact } from '@opensquadron/contracts';
import { PublicKey } from '@solana/web3.js';
import { PHOENIX_ETERNAL_PROGRAM_ID, PHOENIX_PERP_ASSET_MAP } from '../pins.ts';
import { ticksToUsd } from './exact.ts';

/**
 * Layout of the perp asset map account, read from the Rise SDK 0.12.1 decoders and checked against the mainnet
 * account on 2026-12-04: an 8-byte discriminator, a 24-byte header, a 16-byte slot table header and 1024 slots of
 * a 16-byte symbol followed by 1568 bytes of state.
 */
export const ASSET_MAP_SIZE = 1_622_064;
/** The first 8 bytes of sha256("account:perp_asset_map"); the tests recompute it. */
export const ASSET_MAP_DISCRIMINATOR = '8e3673df7cef6c26';
const HEADER = 32, SLOT_TABLE = 16, SLOT_COUNT = 1024, KEY = 16, VALUE = 1568, SLOT = KEY + VALUE;
const FIRST_SLOT = HEADER + SLOT_TABLE;
// Offsets inside one slot's state.
const PRICE_SLOT = 16, PRICE_TICKS = 24, STATIC = 904, FUNDING = 1280, OPEN_INTEREST = 1424, TOMBSTONE = 1450, VARIANT = 1567;

export interface ChainAsset {
  symbol: string;
  marketAccount: Address;
  assetId: number;
  tickSize: bigint;
  baseLotDecimals: number;
  markTicks: bigint;
  /** The slot at which the market's mark price was last set. */
  markSlot: bigint;
  /** USD per base unit. */
  markPrice: Exact;
  funding: {
    cumulativeFundingRate: bigint;
    startIntervalTimestamp: bigint;
    lastFundingUpdateTimestamp: bigint;
    fundingIntervalSeconds: bigint;
    fundingPeriodSeconds: bigint;
    maxFundingRate: bigint;
  };
  openInterestBaseLots: bigint;
  openInterestCapBaseLots: bigint;
}
export interface ChainAssetMap {
  address: Address;
  /** The slot of the RPC read. */
  slot: number;
  assets: Map<string, ChainAsset>;
}

function bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}
function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function decodePerpAssetMap(account: AccountInfo): ChainAssetMap {
  if (account.address !== PHOENIX_PERP_ASSET_MAP) throw new Error('Perp asset map: unexpected account address');
  if (account.owner !== PHOENIX_ETERNAL_PROGRAM_ID) throw new Error('Perp asset map: account is not owned by the Eternal program');
  const data = bytes(account.dataB64);
  if (data.length !== ASSET_MAP_SIZE) throw new Error(`Perp asset map: expected ${ASSET_MAP_SIZE} bytes, read ${data.length}`);
  if (hex(data.subarray(0, 8)) !== ASSET_MAP_DISCRIMINATOR) throw new Error('Perp asset map: discriminator mismatch');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const used = view.getUint32(HEADER, true);
  if (used > SLOT_COUNT) throw new Error('Perp asset map: slot count out of range');
  const assets = new Map<string, ChainAsset>();
  for (let i = 0; i < used; i++) {
    const at = FIRST_SLOT + i * SLOT, value = at + KEY;
    if (data[value + VARIANT] !== 0 || data[value + TOMBSTONE] !== 0) continue; // spot collateral or removed entry
    const key = data.subarray(at, at + KEY);
    const end = key.indexOf(0);
    const symbol = String.fromCharCode(...key.subarray(0, end < 0 ? KEY : end));
    if (!/^[A-Za-z0-9._-]{1,16}$/.test(symbol)) continue; // not a symbol we could ask the API about
    if (assets.has(symbol)) throw new Error(`Perp asset map: duplicate symbol ${symbol}`);
    const tickSize = view.getBigUint64(value + STATIC + 32, true), baseLotDecimals = view.getInt8(value + STATIC + 42);
    const markTicks = view.getBigUint64(value + PRICE_TICKS, true);
    const f = value + FUNDING;
    assets.set(symbol, {
      symbol, marketAccount: new PublicKey(data.subarray(value + STATIC, value + STATIC + 32)).toBase58(),
      assetId: view.getUint16(value + STATIC + 40, true) + view.getUint16(value + STATIC + 44, true) * 65536,
      tickSize, baseLotDecimals, markTicks, markSlot: view.getBigUint64(value + PRICE_SLOT, true),
      markPrice: ticksToUsd(markTicks, tickSize, baseLotDecimals),
      funding: {
        cumulativeFundingRate: view.getBigInt64(f + 32, true), startIntervalTimestamp: view.getBigUint64(f + 40, true),
        lastFundingUpdateTimestamp: view.getBigUint64(f + 48, true), fundingIntervalSeconds: view.getBigUint64(f + 56, true),
        fundingPeriodSeconds: view.getBigUint64(f + 64, true), maxFundingRate: view.getBigInt64(f + 72, true),
      },
      openInterestBaseLots: view.getBigUint64(value + OPEN_INTEREST, true),
      openInterestCapBaseLots: view.getBigUint64(value + OPEN_INTEREST + 8, true),
    });
  }
  return { address: account.address, slot: account.slot, assets };
}
