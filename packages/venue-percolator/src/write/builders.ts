import type { BuildEnv, Ctx, InnerPlan, Ix, OuterPrelude, PerpsVenue } from '@opensquadron/contracts';
import { PerpPositionSchema, PerpQuoteSchema } from '@opensquadron/contracts';
import { compare, multiply, toRaw } from '@opensquadron/risk';
import { isWithinSlippageBand, slippageLimitAtoms } from '../read/math.ts';
import { bilateralDecoder, decode, decodePercolatorInstruction, explainError } from './decode.ts';
import { env, ephemeral, invalid, market, ownedPortfolios, PercolatorWriteError, portfolio, portfolioRent, verified } from './state.ts';
import { createStatus } from './status.ts';
import { CORE, DEX, LP, MARKETS, SYSTEM, TOKEN, USDC, addressAt, atoms, bilateralTrade,
  closeAccount, collateral, createAccount, decimal, init, marketFor, matcherTrade, refresh, tokenAccount } from './wire.ts';

/** Bilateral execution requires this public owner to co-sign the outer Squads execute. */
export interface WriteOptions {
  bilateral?: { portfolio: string; owner: string };
  round?: unknown;
  readGateFile?: (path: string) => Promise<string | null>;
  gate?: unknown;
}
type WriteMethods = Pick<PerpsVenue, 'buildOpen' | 'buildClose' | 'buildExit' | 'buildOuterPrelude' | 'decode' | 'explainError' | 'status' | 'settlement'>;
const U64_MAX = (1n << 64n) - 1n;
const DEFAULT_MAX_LOSING_CRANKS = 4;

function plan(instructions: Ix[], e: BuildEnv, ephemeralSigners = 0, decodeInstruction = decode): InnerPlan {
  return { vaultIndex: e.vaultIndex, instructions, lookupTables: [], ephemeralSigners,
    actions: instructions.map(i => { const action = decodeInstruction(i); if (!action) throw new Error('Instruction cannot be decoded'); return action; }) };
}
function cap(capital: bigint, deposit: bigint): void {
  if (capital + deposit > 5_000_000n) throw new PercolatorWriteError('collateralCap', 'Percolator collateral is capped at 5 USDC per portfolio');
}
function bps(value: number): bigint { if (!Number.isInteger(value) || value < 0 || value > 10000) throw new RangeError('Invalid slippage'); return BigInt(value); }
function positive(value: bigint): bigint { if (value <= 0n) throw new RangeError('Amount must be positive'); return value; }
function unbound(state: ReturnType<typeof portfolio>): void { if (state.matcher !== SYSTEM) invalid('Vault portfolio must not have a bound matcher'); }
async function funding(c: Ctx, owner: string, amount: bigint): Promise<void> {
  const [a] = await verified(c, [tokenAccount(owner)]);
  if (!a || a.owner !== TOKEN || a.executable) invalid('Missing vault USDC token account');
  const b = Buffer.from(a.dataB64, 'base64');
  if (b.length !== 165 || addressAt(b, 0) !== USDC || addressAt(b, 32) !== owner || b[108] !== 1) invalid('Invalid vault USDC token account');
  if (b.readBigUInt64LE(64) < amount) throw new Error('Insufficient vault USDC');
}
async function tradeState(c: Ctx, symbol: string, options: WriteOptions) {
  const m = marketFor(symbol);
  const [a, other] = await verified(c, [m.address, options.bilateral?.portfolio ?? LP]);
  const state = market(a), counterparty = portfolio(other, options.bilateral?.owner);
  if (state.status !== 0 || state.mark === 0n) invalid('Market is not active');
  if (options.bilateral) unbound(counterparty);
  return { market: state, counterparty };
}

function unsettledGainAtoms(m: ReturnType<typeof market>, leg: ReturnType<typeof portfolio>['legs'][number]): bigint {
  if (leg.side === 0 || leg.basis === 0n) return 0n;
  const k = leg.side === 1 ? m.kLong : m.kShort;
  if (k <= leg.entryK) return 0n;
  const gain = (leg.basis * (k - leg.entryK)) / 1_000_000n;
  return gain > U64_MAX ? U64_MAX : gain;
}

/**
 * When a market's realizedPool is below totalPosPnl (plus any newly settling profit), permissionless
 * RefreshLeg on the winning portfolio alone leaves a flat leg with unsettled posPnl on a ramping market.
 * Scan solvent unrefreshed losing legs on the same market and enqueue RefreshLeg([10, 0]) cranks first.
 */
async function appendLosingLegCranks(
  c: Ctx,
  marketAddress: string,
  extraPosPnl: bigint,
  excludePortfolios: ReadonlySet<string>,
  pairs: Map<string, Ix>,
  add: (marketAddress: string, account: string) => void,
  maxLosers = DEFAULT_MAX_LOSING_CRANKS,
): Promise<void> {
  const [mktAcc] = await verified(c, [marketAddress]);
  const m = market(mktAcc);
  let realizedPool = m.realizedPool;
  let totalPosPnl = m.totalPosPnl + extraPosPnl;
  let insFronted = m.insFronted;
  if (realizedPool >= totalPosPnl) return;

  const candidates = await c.rpc.getProgramAccounts(CORE, [
    { dataSize: 976 },
    { memcmp: { offset: 24, bytesB58: DEX } },
  ]);
  const losers: Array<{ address: string; loss: bigint; burned: bigint; capDeb: bigint }> = [];
  const seen = new Set<string>();
  for (const acc of candidates) {
    if (seen.has(acc.address)) continue;
    seen.add(acc.address);
    let pfl: ReturnType<typeof portfolio>;
    try { pfl = portfolio(acc); } catch { continue; }
    for (const leg of pfl.legs) {
      if (leg.market !== marketAddress || leg.side === 0 || leg.basis === 0n) continue;
      const kSide = leg.side === 1 ? m.kLong : m.kShort;
      if (leg.entryK <= kSide) continue;
      const rawLoss = (leg.basis * (leg.entryK - kSide) + 999_999n) / 1_000_000n;
      const loss = rawLoss > U64_MAX ? U64_MAX : rawLoss;
      // Skip bankrupt legs: permissionless RefreshLeg([10, 0]) reverts with insufficientMargin (107).
      if (loss === 0n || loss > leg.pnl + pfl.capital + leg.locked) continue;
      const burned = loss < leg.pnl ? loss : leg.pnl;
      const capDeb = loss - burned;
      losers.push({ address: acc.address, loss, burned, capDeb });
    }
  }

  const apply = (item: { burned: bigint; capDeb: bigint }) => {
    const repay = item.capDeb < insFronted ? item.capDeb : insFronted;
    insFronted -= repay;
    realizedPool += item.capDeb - repay;
    totalPosPnl = totalPosPnl > item.burned ? totalPosPnl - item.burned : 0n;
  };

  // Credit any losing portfolios already queued for this market before selecting additional cranks.
  const remaining: typeof losers = [];
  for (const l of losers) {
    if (pairs.has(`${marketAddress}:${l.address}`)) apply(l);
    else if (!excludePortfolios.has(l.address)) remaining.push(l);
  }
  if (realizedPool >= totalPosPnl) return;

  remaining.sort((a, b) => (b.loss > a.loss ? 1 : b.loss < a.loss ? -1 : a.address.localeCompare(b.address)));
  let added = 0;
  for (const l of remaining) {
    if (added >= maxLosers || realizedPool >= totalPosPnl) break;
    add(marketAddress, l.address);
    apply(l);
    added++;
  }
}

/**
 * Builds a permissionless RefreshLeg([10, 0]) crank to settle any flat leg(s) on `portfolioAddress`,
 * prepending unrefreshed solvent losing legs on the same market when unsettled profit exceeds realizedPool.
 */
export async function buildSettleCrank(
  c: Ctx,
  portfolioAddress: string,
  options: { maxLosers?: number } = {},
): Promise<OuterPrelude> {
  const [acc] = await verified(c, [portfolioAddress]);
  const state = portfolio(acc);
  const flatLegs = state.legs.filter(l => l.side === 0 && l.basis === 0n);
  if (flatLegs.length === 0) return { instructions: [], lookupTables: [], computeUnitLimit: 0 };
  const pairs = new Map<string, Ix>();
  const add = (marketAddress: string, account: string) => {
    if (!Object.values(MARKETS).some(m => m.address === marketAddress)) invalid('Portfolio holds an unsupported market');
    pairs.set(`${marketAddress}:${account}`, refresh(marketAddress, account));
  };
  const exclude = new Set([portfolioAddress]);
  const marketsDone = new Set<string>();
  for (const leg of flatLegs) {
    if (marketsDone.has(leg.market)) continue;
    marketsDone.add(leg.market);
    if (flatLegs.some(l => l.market === leg.market && l.pnl > 0n)) {
      await appendLosingLegCranks(c, leg.market, 0n, exclude, pairs, add, options.maxLosers);
    }
    add(leg.market, portfolioAddress);
  }
  return {
    instructions: [...pairs.values()],
    lookupTables: [],
    computeUnitLimit: Math.min(400_000, Math.max(100_000, pairs.size * 60_000)),
  };
}

export function createPercolatorWrite(options: WriteOptions = {}): WriteMethods {
  // Snapshot configuration, so caller mutation cannot switch counterparties between build and execute.
  options = { ...options, ...(options.bilateral ? { bilateral: { ...options.bilateral } } : {}) };
  const checkStatus = createStatus(options.round, {
    ...(options.bilateral ? { bilateral: options.bilateral } : {}),
    ...(options.readGateFile ? { readGateFile: options.readGateFile } : {}),
    ...(options.gate !== undefined ? { gate: options.gate } : {}),
  });
  const decodeInstruction = options.bilateral ? bilateralDecoder(options.bilateral.portfolio) : decode;
  const trade = (account: string, owner: string, symbol: string, buy: boolean, close: boolean, quantity: bigint, price: bigint) => options.bilateral
    ? bilateralTrade(account, owner, options.bilateral.portfolio, options.bilateral.owner, symbol, close ? !buy : buy, close ? 1 : 0, quantity, price)
    : matcherTrade(account, owner, symbol, buy, quantity, price);
  const methods: WriteMethods = {
    status: (c, vault) => checkStatus(c, vault),
    decode: decodeInstruction, explainError,
    settlement: async (c, _t, signature) => {
      const [s] = await c.rpc.getSignatureStatuses([signature]);
      if (!s || s.confirmationStatus === 'processed' || !s.confirmationStatus) return { state: 'failed', code: 'executionUnconfirmed', retryable: true };
      return s.err ? { state: 'failed', code: s.err, retryable: false } : { state: 'filled', fillSig: signature };
    },
    buildOpen: async (c, q, e) => {
      PerpQuoteSchema.parse(q); env(e);
      if (q.venue !== 'percolator') throw new Error('Wrong venue');
      const amount = positive(atoms(q.request.collateralUsd)); cap(0n, amount);
      const quantity = positive(atoms(q.sizeBase)), price = positive(atoms(q.limitPrice)), reference = positive(atoms(q.expectedPrice));
      bps(q.request.maxSlippageBps);
      const buy = q.request.side === 'long';
      if (!isWithinSlippageBand(price, reference, q.request.maxSlippageBps, buy)) throw new Error('Limit price outside quoted band');
      await tradeState(c, q.request.symbol, options);
      const accounts = await ownedPortfolios(c, e.vault);
      if (accounts.length > 1) throw new PercolatorWriteError('portfolioSelection', 'Choose one vault portfolio before opening');
      const instructions: Ix[] = [];
      let account: string;
      if (accounts.length) {
        account = accounts[0]!.address;
        const state = portfolio(accounts[0], e.vault); unbound(state); cap(state.capital + state.locked, amount);
        const leg = state.legs.find(l => l.market === marketFor(q.request.symbol).address);
        if (leg && leg.side !== (buy ? 1 : 2)) throw new Error('An open must not close or flip an existing leg');
      } else {
        account = ephemeral(e);
        const [exists] = await verified(c, [account]);
        if (exists) invalid('Ephemeral portfolio already exists');
        instructions.push(createAccount(account, e.vault, await portfolioRent(c)), init(account, e.vault));
      }
      await funding(c, e.vault, amount);
      const frozenPrice = options.bilateral ? reference : price;
      instructions.push(collateral(account, e.vault, amount, true), trade(account, e.vault, q.request.symbol, buy, false, quantity, frozenPrice));
      const planDecode = options.bilateral
        ? bilateralDecoder(options.bilateral.portfolio, {
          vault: e.vault,
          percolatorPortfolioOwners: new Map([[account, e.vault], [options.bilateral.portfolio, options.bilateral.owner]]),
          requireVerifiedPortfolioOwners: true,
          squadronKeys: new Set([e.vault, ...e.ephemeralSigners]),
        })
        : decodeInstruction;
      return { ...plan(instructions, e, accounts.length ? 0 : 1, planDecode), priceBand: { limitPrice: decimal(frozenPrice), referencePrice: decimal(reference), bandBps: q.request.maxSlippageBps } };
    },
    buildClose: async (c, p, fraction, slippage, e) => {
      PerpPositionSchema.parse(p); env(e); bps(slippage);
      if (p.venue !== 'percolator' || p.owner !== e.vault || compare(fraction, '0') <= 0 || compare(fraction, '1') > 0) throw new Error('Invalid close request');
      const [a] = await verified(c, [p.account]);
      const state = portfolio(a, e.vault); unbound(state);
      const leg = state.legs.find(l => l.market === marketFor(p.symbol).address && l.side === (p.side === 'long' ? 1 : 2));
      if (!leg || leg.basis === 0n) invalid('Position has no matching open leg');
      const { market: m, counterparty } = await tradeState(c, p.symbol, options);
      const oi = p.side === 'long' ? m.oiLong : m.oiShort, raw = p.side === 'long' ? m.rawLong : m.rawShort;
      if (oi === 0n || raw === 0n) invalid('Invalid open interest');
      // On-chain legCloseCap: ceil(rawBasis * OI / totalRawBasis), capped by OI.
      const capQty = (leg.basis * oi + raw - 1n) / raw;
      let full = capQty < oi ? capQty : oi;
      if (options.bilateral) {
        const otherLeg = counterparty.legs.find(l => l.market === marketFor(p.symbol).address && l.side === (p.side === 'long' ? 2 : 1));
        const otherOi = p.side === 'long' ? m.oiShort : m.oiLong, otherRaw = p.side === 'long' ? m.rawShort : m.rawLong;
        if (!otherLeg || !otherOi || !otherRaw) invalid('Counterparty has no opposite open leg');
        const otherCap = (otherLeg.basis * otherOi + otherRaw - 1n) / otherRaw;
        if (otherCap < full) full = otherCap;
        if (otherOi < full) full = otherOi;
      }
      const quantity = positive(BigInt(toRaw(multiply(full.toString(), fraction), 0, 'floor')));
      const buy = p.side === 'short';
      const price = positive(slippageLimitAtoms(m.mark, slippage, buy));
      const frozenPrice = options.bilateral ? m.mark : price;
      const planDecode = options.bilateral
        ? bilateralDecoder(options.bilateral.portfolio, {
          vault: e.vault,
          percolatorPortfolioOwners: new Map([[p.account, e.vault], [options.bilateral.portfolio, options.bilateral.owner]]),
          requireVerifiedPortfolioOwners: true,
          squadronKeys: new Set([e.vault, ...e.ephemeralSigners]),
        })
        : decodeInstruction;
      return { ...plan([trade(p.account, e.vault, p.symbol, buy, true, quantity, frozenPrice)], e, 0, planDecode),
        priceBand: { limitPrice: decimal(frozenPrice), referencePrice: decimal(m.mark), bandBps: slippage } };
    },
    buildExit: async (c, vault, e) => {
      env(e); if (vault !== e.vault) throw new Error('Vault mismatch');
      const accounts = await ownedPortfolios(c, vault);
      if (accounts.length !== 1) throw new PercolatorWriteError('portfolioSelection', 'Exit requires one vault portfolio');
      const a = accounts[0]!, state = portfolio(a, vault); unbound(state);
      if (state.legs.some(l => l.side !== 0 || l.basis !== 0n)) throw new PercolatorWriteError('openLeg', 'Close every open leg before exiting');
      if (state.legs.length || state.locked || state.mm || state.im) throw new PercolatorWriteError('unsettledCapital', 'Settle remaining portfolio state before exiting');
      await funding(c, vault, 0n);
      const exitDecode = (ix: Ix) => decodePercolatorInstruction(ix, {
        vault,
        percolatorPortfolioOwners: new Map([[a.address, vault]]),
        requireVerifiedPortfolioOwners: true,
        squadronKeys: new Set([vault]),
      }).actions[0] ?? null;
      return plan([...(state.capital > 0n ? [collateral(a.address, vault, state.capital, false)] : []), closeAccount(a.address, vault)], e, 0, exitDecode);
    },
    buildOuterPrelude: async (c, t) => {
      const pairs = new Map<string, Ix>();
      const add = (marketAddress: string, account: string) => {
        if (!Object.values(MARKETS).some(m => m.address === marketAddress)) invalid('Portfolio holds an unsupported market');
        pairs.set(`${marketAddress}:${account}`, refresh(marketAddress, account));
      };
      const settleFlatLegs = async (account: string, state: ReturnType<typeof portfolio>) => {
        const flatLegs = state.legs.filter(l => l.side === 0 && l.basis === 0n);
        const done = new Set<string>();
        for (const leg of flatLegs) {
          if (done.has(leg.market)) continue;
          done.add(leg.market);
          if (flatLegs.some(l => l.market === leg.market && l.pnl > 0n)) {
            await appendLosingLegCranks(c, leg.market, 0n, new Set([account]), pairs, add);
          }
          add(leg.market, account);
        }
      };
      for (const action of t.actions) {
        if ('venue' in action && action.venue !== 'percolator') continue;
        if ((action.kind === 'perp.collateral' && action.direction === 'withdraw') ||
            (action.kind === 'perp.account' && action.op === 'close')) {
          const [acc] = await verified(c, [action.account]);
          if (acc) await settleFlatLegs(action.account, portfolio(acc));
          continue;
        }
        let account: string | undefined, traded: string | undefined, isClose = false;
        if (action.kind === 'perp.open' || action.kind === 'perp.close') {
          account = action.account; traded = marketFor(action.market).address; isClose = action.kind === 'perp.close';
        } else if (action.kind === 'unknown' && action.programId === CORE) {
          const b = Buffer.from(action.dataHex, 'hex');
          if (b.length !== 20 || b[0] !== 23 || b[1] !== 1 || b[2] !== 4 || b[3]! > 1) invalid('Unsupported Percolator prelude action');
          account = action.accounts[1]?.pubkey; traded = action.accounts[6]?.pubkey; isClose = true;
        }
        if (!account || !traded) continue;
        const counterparty = options.bilateral?.portfolio ?? LP;
        const [taker, other, lp] = await verified(c, [account, counterparty, LP]);
        const takerState = taker ? portfolio(taker) : null;
        if (takerState) {
          for (const leg of takerState.legs) if (leg.market !== traded && leg.side !== 0) add(leg.market, account);
        }
        for (const leg of portfolio(other, options.bilateral?.owner).legs) if (leg.side !== 0) add(leg.market, counterparty);
        // Required even when LP's only leg belongs to the traded market.
        const lpState = portfolio(lp);
        if (lpState.legs.some(l => l.market === traded)) add(traded, LP);
        if (takerState) {
          await settleFlatLegs(account, takerState);
          if (isClose) {
            const closingLeg = takerState.legs.find(l => l.market === traded && l.side !== 0 && l.basis > 0n);
            if (closingLeg) {
              const [mktAcc] = await verified(c, [traded]);
              const gain = unsettledGainAtoms(market(mktAcc), closingLeg);
              if (gain > 0n || closingLeg.pnl > 0n) {
                await appendLosingLegCranks(c, traded, gain, new Set([account]), pairs, add);
              }
            }
          }
        }
      }
      return { instructions: [...pairs.values()], lookupTables: [], computeUnitLimit: 400000 };
    },
  };
  return methods;
}
const defaults = createPercolatorWrite();
export const buildOpen = defaults.buildOpen;
export const buildClose = defaults.buildClose;
export const buildExit = defaults.buildExit!;
export const buildOuterPrelude = defaults.buildOuterPrelude;
export const settlement = defaults.settlement;
