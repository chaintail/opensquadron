// Apache-2.0; extracted from percolator-cli dc6bdde. See NOTICE and upstream.json.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { AccountMeta } from "@solana/web3.js";
import { IX, MAX_LEGS, SEED, TOKEN_PROGRAM_ID, TRADE_MODE } from "./constants.ts";

const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });

function data(len: number, op: number): Buffer {
  const b = Buffer.alloc(len);
  b.writeUInt8(op, 0);
  return b;
}
const ix = (programId: PublicKey, keys: AccountMeta[], d: Buffer) =>
  new TransactionInstruction({ programId, keys, data: d });

// ---------------------------------------------------------------- PDAs
export function deriveDexVault(programId: PublicKey, dex: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED.DEX_VAULT, dex.toBuffer()], programId);
}

export interface VaultAccounts {
  dex: PublicKey;
  mint: PublicKey;
  vault: PublicKey;
  tokenProgram?: PublicKey;
}
const tok = (v: VaultAccounts) => v.tokenProgram ?? TOKEN_PROGRAM_ID;


/** op 5. `portfolio` must be a fresh PORTFOLIO_SIZE account owned by the program. */
export function initPortfolio(p: PublicKey, a: { dex: PublicKey; portfolio: PublicKey; owner: PublicKey }) {
  return ix(p, [w(a.dex), w(a.portfolio), r(a.owner, true)], Buffer.from([IX.InitPortfolio]));
}

/** op 6. Anyone (`depositor`) may fund any portfolio. */
export function depositCollateral(p: PublicKey, v: VaultAccounts, a: { portfolio: PublicKey; depositor: PublicKey; sourceToken: PublicKey; amount: bigint }) {
  const d = data(9, IX.DepositCollateral);
  d.writeBigUInt64LE(a.amount, 1);
  return ix(p, [w(v.dex), w(a.portfolio), r(a.depositor, true), w(a.sourceToken), r(v.mint), w(v.vault), r(tok(v))], d);
}

/** op 7. Requires every open leg refreshed in the same slot — wrap with `withLegRefresh`. */
export function withdrawCollateral(p: PublicKey, v: VaultAccounts, a: { portfolio: PublicKey; owner: PublicKey; destToken: PublicKey; amount: bigint }) {
  const d = data(9, IX.WithdrawCollateral);
  d.writeBigUInt64LE(a.amount, 1);
  return ix(p, [w(v.dex), w(a.portfolio), r(a.owner, true), w(a.destToken), r(v.mint), w(v.vault), r(tok(v))], d);
}


/** op 10. Permissionless (or owner-signed when `forceHaircut = true`, realizing flat-leg posPnl pro-rata even when R_m < P+_m). */
export function refreshLeg(p: PublicKey, a: {
  dex: PublicKey; market: PublicKey; portfolio: PublicKey; forceHaircut?: boolean; owner?: PublicKey;
}) {
  const keys = [w(a.dex), w(a.market), w(a.portfolio)];
  if (a.forceHaircut) {
    if (!a.owner) {
      throw new Error("refreshLeg: forceHaircut=true requires portfolio owner signer");
    }
    keys.push(r(a.owner, true));
  }
  return ix(p, keys, Buffer.from([IX.RefreshLeg, a.forceHaircut ? 1 : 0]));
}

/** op 10, optFlag 2 (`probeBankrupt`, Program.lean:1352-1367). Permissionless: verifies the leg is bankrupt at the live K
 *  (`loss > posPnl + capital + lockedMm`, else positionHealthy 116) WITHOUT settling anything and stamps it fresh for the
 *  slot, so a Liquidate of ANOTHER leg of the same portfolio passes the all-legs-fresh check. */
export function refreshLegProbe(p: PublicKey, a: { dex: PublicKey; market: PublicKey; portfolio: PublicKey }) {
  return ix(p, [w(a.dex), w(a.market), w(a.portfolio)], Buffer.from([IX.RefreshLeg, 2]));
}

/**
 * op 11. Bilateral: both owners sign. mode OPEN = both increase (L long, S short);
 * CLOSE = both reduce. execPrice 0 = at mark; otherwise within maxMoveBps of mark.
 * OPEN requires every open leg of both portfolios refreshed this slot — wrap with `withLegRefresh`.
 */
export function trade(p: PublicKey, a: {
  dex: PublicKey; market: PublicKey; longPortfolio: PublicKey; longOwner: PublicKey;
  shortPortfolio: PublicKey; shortOwner: PublicKey; mode: number; qty: bigint; execPrice?: bigint;
}) {
  const d = data(18, IX.Trade);
  d.writeUInt8(a.mode, 1);
  d.writeBigUInt64LE(a.qty, 2);
  d.writeBigUInt64LE(a.execPrice ?? 0n, 10);
  return ix(p, [w(a.dex), w(a.market), w(a.longPortfolio), r(a.longOwner, true), w(a.shortPortfolio), r(a.shortOwner, true)], d);
}
export const tradeOpen = (p: PublicKey, a: Omit<Parameters<typeof trade>[1], "mode">) => trade(p, { ...a, mode: TRADE_MODE.OPEN });
export const tradeClose = (p: PublicKey, a: Omit<Parameters<typeof trade>[1], "mode">) => trade(p, { ...a, mode: TRADE_MODE.CLOSE });


/** op 19. Empty Portfolio (owner), empty InsReceipt (owner), or Tombstoned Market (admin, or anyone if burned). */
export function closeAccount(p: PublicKey, a: { account: PublicKey; authority: PublicKey; destination: PublicKey }) {
  return ix(p, [w(a.account), r(a.authority, true), w(a.destination)], Buffer.from([IX.CloseAccount]));
}


const U64_MAX = (1n << 64n) - 1n;
/** Throw unless `v` is a bigint in 0..2^64-1 (Buffer.writeBigUInt64LE would otherwise throw an opaque RangeError). */
function reqU64(fn: string, name: string, v: bigint): bigint {
  if (typeof v !== "bigint" || v < 0n || v > U64_MAX) throw new RangeError(`${fn}: ${name} must be a u64 bigint, got ${String(v)}`);
  return v;
}
/** Throw if any two of the named accounts are the same key (the program rejects duplicates as aliasedAccounts 109). */
function reqDistinct(fn: string, named: [string, PublicKey][]) {
  const seen = new Map<string, string>();
  for (const [name, key] of named) {
    const b58 = key.toBase58();
    const prev = seen.get(b58);
    if (prev !== undefined) throw new Error(`${fn}: ${name} must be distinct from ${prev} (${b58})`);
    seen.set(b58, name);
  }
}


/** One market leg of a `tradeWithMatcher` basket. */
export interface MatcherLeg {
  market: PublicKey;
  /** TRADE_MODE.OPEN (0), CLOSE (1) or NETTED/FLIP (4). Prefer NETTED: it reduces, hands off, opens and flips as needed. */
  mode: number;
  /** OPEN/NETTED: true = taker BUYS (goes long). CLOSE: true = taker currently HOLDS the long it is reducing (i.e. taker SELLS). */
  takerIsLong: boolean;
  /** Max base quantity (E6). The matcher may fill LESS (PropAMM clamps to its maxFillQty); there is no min-fill field. */
  maxQty: bigint;
  /** Worst acceptable exec price (E6): buys fill only at <= limit, sells only at >= limit (else execPriceClamp 130).
   *  0 / omitted = NO limit (the fill is then only bounded by the market's maxMoveBps band around mark). */
  limitPrice?: bigint;
}
/** True when the taker is economically buying on this leg (Program.lean:2282-2283 / Matcher.lean:290). */
export const matcherLegIsBuy = (l: { mode: number; takerIsLong: boolean }) =>
  (l.mode !== TRADE_MODE.CLOSE && l.takerIsLong) || (l.mode === TRADE_MODE.CLOSE && !l.takerIsLong);

/**
 * op 23 TradeWithMatcher (Program.lean:2310-2401). SINGLE-SIGNER taker trade against an LP portfolio whose owner
 * bound `matcherCtx` with `setPortfolioMatcher` — the LP does NOT sign. Core CPIs the matcher program once with all
 * k offers (0 signers, only `matcherCtx` writable), validates the returned (execPrice, fillQty) per leg and settles
 * through the same tradeCore as `trade`.
 *
 * Accounts: dex(W), takerPortfolio(W), taker(S), lpPortfolio(W), matcherProgram, matcherCtx(W), market_0..k-1 (W),
 *           then optional trailing read-only accounts (`extraAccounts`).
 * Data (2 + 18k B): [23, k, (mode:u8, takerIsLong:u8, maxQty:u64, limitPrice:u64) x k].
 *
 * `extraAccounts`: the FIRST one is forwarded read-only to the matcher as its `extraAcc` (Program.lean:2386-2389;
 * ignored by the PropAMM, the LimitMatcher wants the Instructions sysvar there); it must not duplicate an earlier
 * account. Further trailing accounts are ignored at 887ba02.
 *
 * FRESHNESS: every OTHER open leg of the taker AND of the LP must have been refreshed (RefreshLeg) earlier in the
 * same slot — i.e. in the same transaction — or the trade fails with stalePortfolioLeg (122); this includes the
 * second leg of the taker's own basket when unwinding it. Wrap the instruction with `withLegRefresh`.
 */
export function tradeWithMatcher(p: PublicKey, a: {
  dex: PublicKey; takerPortfolio: PublicKey; taker: PublicKey; lpPortfolio: PublicKey;
  matcherProgram: PublicKey; matcherCtx: PublicKey; legs: MatcherLeg[]; extraAccounts?: PublicKey[];
}) {
  const fn = "tradeWithMatcher";
  const k = a.legs?.length ?? 0;
  if (k < 1 || k > MAX_LEGS) throw new RangeError(`${fn}: needs 1..${MAX_LEGS} legs, got ${k}`);
  if (a.matcherProgram.equals(p)) throw new Error(`${fn}: matcherProgram must not be the percolator program itself`);
  const extras = a.extraAccounts ?? [];
  reqDistinct(fn, [
    ["dex", a.dex], ["takerPortfolio", a.takerPortfolio], ["taker", a.taker], ["lpPortfolio", a.lpPortfolio],
    ["matcherProgram", a.matcherProgram], ["matcherCtx", a.matcherCtx],
    ...a.legs.map((l, i): [string, PublicKey] => [`legs[${i}].market`, l.market]),
    ...extras.map((e, i): [string, PublicKey] => [`extraAccounts[${i}]`, e]),
  ]);
  const d = data(2 + 18 * k, IX.TradeWithMatcher);
  d.writeUInt8(k, 1);
  a.legs.forEach((l, i) => {
    if (l.mode !== TRADE_MODE.OPEN && l.mode !== TRADE_MODE.CLOSE && l.mode !== TRADE_MODE.NETTED)
      throw new RangeError(`${fn}: legs[${i}].mode must be 0 (open), 1 (close) or 4 (netted), got ${l.mode}`);
    if (typeof l.takerIsLong !== "boolean") throw new TypeError(`${fn}: legs[${i}].takerIsLong must be a boolean`);
    if (reqU64(fn, `legs[${i}].maxQty`, l.maxQty) === 0n) throw new RangeError(`${fn}: legs[${i}].maxQty must be > 0`);
    const o = 2 + 18 * i;
    d.writeUInt8(l.mode, o);
    d.writeUInt8(l.takerIsLong ? 1 : 0, o + 1);
    d.writeBigUInt64LE(l.maxQty, o + 2);
    d.writeBigUInt64LE(reqU64(fn, `legs[${i}].limitPrice`, l.limitPrice ?? 0n), o + 10);
  });
  return ix(p, [
    w(a.dex), w(a.takerPortfolio), r(a.taker, true), w(a.lpPortfolio), r(a.matcherProgram), w(a.matcherCtx),
    ...a.legs.map((l) => w(l.market)), ...extras.map((e) => r(e)),
  ], d);
}
