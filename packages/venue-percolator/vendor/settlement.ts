// @ts-nocheck -- extracted pinned upstream protocol arithmetic; see NOTICE.
import { PublicKey } from "@solana/web3.js";
import { ADL_ONE, BPS_DEN, POS_SCALE, SIDE, STATUS, PflOff } from "./constants.ts";
import { parseMarket, parsePortfolio } from "./parsers.ts";
const RAMP_FRONT_COOLDOWN = 150n;
export const U64_MAX = (1n << 64n) - 1n;
/** Byte offsets the shared parsers do not expose (Layout.lean:137, :203). */
export const MKT_DEFICIT_MODE_OFF = 5;
export const LEG_BANKRUPT_MARK_OFF = 2;

// ---------------------------------------------------------------- state
export interface MktState {
  key: string; marketId: bigint; status: number;
  markPrice: bigint; lastOracleSlot: bigint; maxStaleness: bigint; lastRampSlot: bigint;
  imBps: bigint; mmBps: bigint; liqFeeBps: bigint; maxMoveBps: bigint; minMm: bigint; maxFrontBps: bigint;
  realizedPool: bigint; insurance: bigint; insFronted: bigint; totalPosPnl: bigint;
  oiLong: bigint; oiShort: bigint; rawBasisLong: bigint; rawBasisShort: bigint;
  adlLong: bigint; adlShort: bigint; kLong: bigint; kShort: bigint; deficitMode: number;
}
export interface LegState {
  index: number; side: number; market: string; marketId: bigint;
  rawBasis: bigint; entryK: bigint; posPnl: bigint; cachedMm: bigint; cachedIm: bigint; lastRefreshSlot: bigint; lockedMm: bigint;
  bankruptMark: number;
}
export interface PflState {
  key: string; owner: string; dex: string;
  capital: bigint; totalLockedMm: bigint; totalMm: bigint; totalIm: bigint;
  legs: LegState[];
}

export function marketState(key: PublicKey | string, b: Buffer): MktState {
  const m = parseMarket(b);
  return {
    key: typeof key === "string" ? key : key.toBase58(), marketId: m.marketId, status: m.status,
    markPrice: m.markPrice, lastOracleSlot: m.lastOracleSlot, maxStaleness: m.maxStaleness, lastRampSlot: m.lastRampSlot,
    imBps: m.imBps, mmBps: m.mmBps, liqFeeBps: m.liqFeeBps, maxMoveBps: m.maxMoveBps, minMm: m.minMm, maxFrontBps: m.maxFrontBps,
    realizedPool: m.realizedPool, insurance: m.insurance, insFronted: m.insFronted, totalPosPnl: m.totalPosPnl,
    oiLong: m.oiLong, oiShort: m.oiShort, rawBasisLong: m.rawBasisLong, rawBasisShort: m.rawBasisShort,
    adlLong: m.adlLong, adlShort: m.adlShort, kLong: m.kLong, kShort: m.kShort, deficitMode: b.readUInt8(MKT_DEFICIT_MODE_OFF),
  };
}
export function portfolioState(key: PublicKey | string, b: Buffer): PflState {
  const p = parsePortfolio(b);
  return {
    key: typeof key === "string" ? key : key.toBase58(), owner: p.owner.toBase58(), dex: p.dex.toBase58(),
    capital: p.capital, totalLockedMm: p.totalLockedMm, totalMm: p.totalMm, totalIm: p.totalIm,
    legs: p.legs.map((l) => ({
      index: l.index, side: l.side, market: l.market.toBase58(), marketId: l.marketId, rawBasis: l.rawBasis, entryK: l.entryK,
      posPnl: l.posPnl, cachedMm: l.cachedMm, cachedIm: l.cachedIm, lastRefreshSlot: l.lastRefreshSlot, lockedMm: l.lockedMm,
      bankruptMark: b.readUInt8(PflOff.headerSize + l.index * PflOff.legStride + LEG_BANKRUPT_MARK_OFF),
    })),
  };
}
export const cloneMkt = (m: MktState): MktState => ({ ...m });
export const clonePfl = (p: PflState): PflState => ({ ...p, legs: p.legs.map((l) => ({ ...l })) });
/** Legs the program's freshness loop covers (active, side != FLAT) — checkAllLegsFreshLoop :316-333. */
export const openLegStates = (p: PflState) => p.legs.filter((l) => l.side !== SIDE.FLAT);

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivCeil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
const sat = (x: bigint) => (x > U64_MAX ? U64_MAX : x);
/** computeMarginWithFloor :223-226 */
export function marginWithFloor(effQty: bigint, mark: bigint, bps: bigint, floor: bigint): bigint {
  if (effQty === 0n) return 0n;
  const r = mulDivCeil(mulDivCeil(effQty, mark, POS_SCALE), bps, BPS_DEN);
  return r < floor ? floor : r;
}
/** deriveAdlU64 :397-399 */

/** proportionalOiForRawU64 :426-432 */
export function proportionalOiForRaw(rawClose: bigint, oiSide: bigint, rawSide: bigint): bigint {
  if (oiSide === 0n || rawSide === 0n) return 0n;
  if (oiSide === rawSide) return min(rawClose, oiSide);
  const c = mulDivCeil(rawClose, oiSide, rawSide);
  return min(c === 0n ? 1n : c, oiSide);
}
const kOf = (m: MktState, side: number) => (side === SIDE.LONG ? m.kLong : m.kShort);
const adlOf = (m: MktState, side: number) => (side === SIDE.LONG ? m.adlLong : m.adlShort);
/** Effective (post-ADL) quantity of a leg: legEffectiveQty :434-439 */
export const legEffQty = (m: MktState, l: Pick<LegState, "side" | "rawBasis">) => (l.side === SIDE.FLAT || l.rawBasis === 0n ? 0n : mulDiv(l.rawBasis, adlOf(m, l.side), ADL_ONE));
/** Notional of a leg at the mark, quote atoms (ceil, as the liquidation fee base). */
export const legNotional = (m: MktState, l: Pick<LegState, "side" | "rawBasis">) => mulDivCeil(legEffQty(m, l), m.markPrice, POS_SCALE);
/** Unsettled PnL of a leg at the market's current K: > 0 gain (floor), < 0 loss (ceil) — settleAndRefreshLeg :670-677. */
export function unsettledPnl(m: MktState, l: Pick<LegState, "side" | "rawBasis" | "entryK">): bigint {
  if (l.side === SIDE.FLAT || l.rawBasis === 0n) return 0n;
  const k = kOf(m, l.side);
  if (k > l.entryK) return sat(mulDiv(l.rawBasis, k - l.entryK, POS_SCALE));
  if (l.entryK > k) return -sat(mulDivCeil(l.rawBasis, l.entryK - k, POS_SCALE));
  return 0n;
}

// ---------------------------------------------------------------- settlement (mutating simulation)
export interface SettleResult {
  /** false = RefreshLeg would REVERT with insufficientMargin 107 (bad debt and allowBankrupt = false); state is then untouched */
  ok: boolean;
  gain: bigint; loss: bigint;
  /** uncollectible part of the loss BEFORE the fronted write-off (loss - posPnl - capital - lockedMm, floored at 0) */
  badDebt: bigint;
  /** part of badDebt written off against insFronted (= insurance that is gone for good) */
  writtenOff: bigint;
  /** what the program returns as `shortfall` (badDebt - writtenOff): unfronted bad debt -> ADL / deficitMode */
  shortfall: bigint;
  /** insFronted repaid into insurance by this settlement */
  repaid: bigint;
  /** newly fronted from insurance to this (winning) leg */
  fronted: bigint;
  /** paid into capital from realizedPool / insurance */
  realized: bigint;
  /** the settlement stamped lastRampSlot (repay or bankruptcy) */
  rampStamped: boolean;
}

/** syncLegMargins :446-483 (cachedMm/Im at the mark, lockedMm rebalanced against the shared free capital). */
export function simSyncLegMargins(m: MktState, p: PflState, leg: LegState, curSlot: bigint): void {
  const eff = legEffQty(m, leg);
  const newMm = marginWithFloor(eff, m.markPrice, m.mmBps, m.minMm);
  const newIm = marginWithFloor(eff, m.markPrice, m.imBps, m.minMm);
  p.totalMm = (p.totalMm >= leg.cachedMm ? p.totalMm - leg.cachedMm : 0n) + newMm;
  p.totalIm = (p.totalIm >= leg.cachedIm ? p.totalIm - leg.cachedIm : 0n) + newIm;
  leg.cachedMm = newMm; leg.cachedIm = newIm; leg.lastRefreshSlot = curSlot; leg.bankruptMark = 0;
  if (leg.lockedMm > newMm) {
    const rel = leg.lockedMm - newMm;
    leg.lockedMm = newMm; p.totalLockedMm -= rel; p.capital += rel;
  } else if (newMm > leg.lockedMm) {
    const topUp = min(newMm - leg.lockedMm, p.capital);
    if (topUp > 0n) { p.capital -= topUp; p.totalLockedMm += topUp; leg.lockedMm += topUp; }
  }
}

/** realizeWinnerPnl :535-580 with forceHaircut = false. Returns the posPnl left on the leg; `out` collects what moved. */
function simRealizeWinner(m: MktState, p: PflState, posPnl: bigint, curSlot: bigint, out: { fronted: bigint; realized: bigint }): bigint {
  if (posPnl === 0n) return 0n;
  const haircut = (x: bigint) => (m.totalPosPnl === 0n || x === 0n || m.realizedPool === 0n ? 0n : mulDiv(x, min(m.realizedPool, m.totalPosPnl), m.totalPosPnl));
  if (m.deficitMode !== 0) {
    if (m.rawBasisLong > 0n || m.rawBasisShort > 0n) return posPnl;
    const pay = haircut(posPnl);
    if (pay > 0n) { m.realizedPool -= pay; p.capital += pay; out.realized += pay; }
    m.totalPosPnl -= posPnl;
    if (m.totalPosPnl === 0n) m.deficitMode = 0;
    return 0n;
  }
  if (m.realizedPool >= m.totalPosPnl && m.totalPosPnl > 0n) {
    const pay = haircut(posPnl);
    if (pay > 0n) { m.realizedPool -= pay; p.capital += pay; out.realized += pay; }
    m.totalPosPnl -= posPnl;
    return 0n;
  }
  const notRamping = m.lastRampSlot === 0n || curSlot < m.lastRampSlot || curSlot - m.lastRampSlot > RAMP_FRONT_COOLDOWN;
  if (m.maxFrontBps > 0n && m.totalPosPnl > 0n && notRamping && m.status === STATUS.ACTIVE && m.adlLong === ADL_ONE && m.adlShort === ADL_ONE) {
    const nav = m.insurance + m.insFronted;
    const capIns = m.maxFrontBps === BPS_DEN ? nav : mulDiv(nav, m.maxFrontBps, BPS_DEN);
    const availIns = capIns > m.insFronted ? min(capIns - m.insFronted, m.insurance) : 0n;
    if (m.realizedPool + availIns >= m.totalPosPnl && posPnl <= m.totalPosPnl) {
      const fromR = min(posPnl, m.realizedPool), fromIns = posPnl - fromR;
      m.realizedPool -= fromR;
      if (fromIns > 0n) { m.insurance -= fromIns; m.insFronted += fromIns; out.fronted += fromIns; }
      p.capital += posPnl; out.realized += posPnl;
      m.totalPosPnl -= posPnl;
      return 0n;
    }
  }
  return posPnl;
}

/**
 * settleAndRefreshLeg :662-691 on (market, portfolio, leg) — MUTATES all three unless it returns ok = false.
 * `allowBankrupt = false` is RefreshLeg / Trade (bad debt reverts), `true` is Liquidate.
 */
export function simSettleLeg(m: MktState, p: PflState, leg: LegState, curSlot: bigint, allowBankrupt: boolean): SettleResult {
  const r: SettleResult = { ok: true, gain: 0n, loss: 0n, badDebt: 0n, writtenOff: 0n, shortfall: 0n, repaid: 0n, fronted: 0n, realized: 0n, rampStamped: false };
  let posPnl = leg.posPnl;
  if (leg.side !== SIDE.FLAT && leg.rawBasis > 0n) {
    const k = kOf(m, leg.side);
    if (k > leg.entryK) {
      const rawGain = sat(mulDiv(leg.rawBasis, k - leg.entryK, POS_SCALE));
      const gain = min(rawGain, min(U64_MAX - posPnl, U64_MAX - m.totalPosPnl));          // satAddGain :609-613
      m.totalPosPnl += gain; posPnl += gain; r.gain = gain;
    } else if (leg.entryK > k) {
      const loss = sat(mulDivCeil(leg.rawBasis, leg.entryK - k, POS_SCALE));
      r.loss = loss;
      const burned = min(loss, posPnl);
      const rem1 = loss - burned;
      const freeDeb = min(rem1, p.capital);
      const rem2 = rem1 - freeDeb;
      const lockDeb = min(rem2, leg.lockedMm);
      const badDebt = rem2 - lockDeb;
      if (badDebt > 0n && !allowBankrupt) return { ...r, ok: false, badDebt };               // writeOffShortfall :595 -> 107
      const prevFronted = m.insFronted;
      posPnl -= burned; m.totalPosPnl -= burned;
      p.capital -= freeDeb;
      leg.lockedMm -= lockDeb; p.totalLockedMm -= lockDeb;
      const wo = min(badDebt, m.insFronted);                                                 // writeOffShortfall :596-601
      m.insFronted -= wo;
      const sf = badDebt - wo;
      if (sf > 0n) m.deficitMode = 1;
      const capDeb = freeDeb + lockDeb;                                                      // creditMarketFromLoser :489-501
      const repay = min(capDeb, m.insFronted);
      m.insFronted -= repay; m.insurance += repay; m.realizedPool += capDeb - repay;
      r.badDebt = badDebt; r.writtenOff = wo; r.shortfall = sf; r.repaid = repay;
      if (sf > 0n || m.insFronted < prevFronted) { m.lastRampSlot = curSlot; r.rampStamped = true; }
    }
    leg.entryK = k;
  }
  leg.posPnl = simRealizeWinner(m, p, posPnl, curSlot, r);
  simSyncLegMargins(m, p, leg, curSlot);
  return r;
}

/** RefreshLeg optFlag 2 (:1352-1367): would the bankrupt probe pass against the current state? (no balances move) */
export function probeWouldPass(m: MktState, p: PflState, leg: LegState): boolean {
  if (leg.side === SIDE.FLAT || leg.rawBasis === 0n) return false;
  const k = kOf(m, leg.side);
  if (!(leg.entryK > k)) return false;
  return sat(mulDivCeil(leg.rawBasis, leg.entryK - k, POS_SCALE)) > leg.posPnl + p.capital + leg.lockedMm;
}
