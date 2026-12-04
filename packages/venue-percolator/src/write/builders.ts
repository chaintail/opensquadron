import type { BuildEnv, Ctx, InnerPlan, Ix, PerpsVenue } from '@opensquadron/contracts';
import { PerpPositionSchema, PerpQuoteSchema } from '@opensquadron/contracts';
import { compare, divide, multiply, toRaw } from '@opensquadron/risk';
import { bilateralDecoder, decode, explainError } from './decode.ts';
import { env, ephemeral, invalid, market, ownedPortfolios, PercolatorWriteError, portfolio, portfolioRent, verified } from './state.ts';
import { createStatus } from './status.ts';
import { CORE, LP, MARKETS, SYSTEM, TOKEN, USDC, addressAt, atoms, bilateralTrade,
  closeAccount, collateral, createAccount, decimal, init, marketFor, matcherTrade, refresh, tokenAccount } from './wire.ts';

/** Bilateral execution requires this public owner to co-sign the outer Squads execute. */
export interface WriteOptions { bilateral?: { portfolio: string; owner: string }; round?: unknown }
type WriteMethods = Pick<PerpsVenue, 'buildOpen' | 'buildClose' | 'buildExit' | 'buildOuterPrelude' | 'decode' | 'explainError' | 'status' | 'settlement'>;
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
export function createPercolatorWrite(options: WriteOptions = {}): WriteMethods {
  // Snapshot configuration, so caller mutation cannot switch counterparties between build and execute.
  options = { ...options, ...(options.bilateral ? { bilateral: { ...options.bilateral } } : {}) };
  const checkStatus = createStatus(options.round);
  const decodeInstruction = options.bilateral ? bilateralDecoder(options.bilateral.portfolio) : decode;
  const trade = (account: string, owner: string, symbol: string, buy: boolean, close: boolean, quantity: bigint, price: bigint) => options.bilateral
    ? bilateralTrade(account, owner, options.bilateral.portfolio, options.bilateral.owner, symbol, close ? !buy : buy, close ? 1 : 0, quantity, price)
    : matcherTrade(account, owner, symbol, buy, quantity, price);
  const methods: WriteMethods = {
    status: async (c, vault) => {
      const result = await checkStatus(c, vault);
      if (options.bilateral) return { ...result, tradable: false, closePath: false, reasons: [...result.reasons, 'Bilateral proof requires G-P0b and G-P1 gate files'] };
      return result;
    },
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
      const slip = bps(q.request.maxSlippageBps), buy = q.request.side === 'long';
      if ((buy && (price < reference || price * 10000n > reference * (10000n + slip))) ||
        (!buy && (price > reference || price * 10000n < reference * (10000n - slip)))) throw new Error('Limit price outside quoted band');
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
      return { ...plan(instructions, e, accounts.length ? 0 : 1, decodeInstruction), priceBand: { limitPrice: decimal(frozenPrice), referencePrice: decimal(reference), bandBps: q.request.maxSlippageBps } };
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
      // A buy's upper bound rounds down; a sell's lower bound rounds up at the USD6 boundary.
      const price = positive(atoms(divide(multiply(decimal(m.mark), (buy ? 10000 + slippage : 10000 - slippage).toString()), '10000', { places: 6, rounding: buy ? 'floor' : 'ceil' })));
      const frozenPrice = options.bilateral ? m.mark : price;
      return { ...plan([trade(p.account, e.vault, p.symbol, buy, true, quantity, frozenPrice)], e, 0, decodeInstruction),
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
      return plan([...(state.capital > 0n ? [collateral(a.address, vault, state.capital, false)] : []), closeAccount(a.address, vault)], e);
    },
    buildOuterPrelude: async (c, t) => {
      const pairs = new Map<string, Ix>();
      const add = (marketAddress: string, account: string) => {
        if (!Object.values(MARKETS).some(m => m.address === marketAddress)) invalid('Portfolio holds an unsupported market');
        pairs.set(`${marketAddress}:${account}`, refresh(marketAddress, account));
      };
      for (const action of t.actions) {
        if ('venue' in action && action.venue !== 'percolator') continue;
        let account: string | undefined, traded: string | undefined;
        if (action.kind === 'perp.open' || action.kind === 'perp.close') { account = action.account; traded = marketFor(action.market).address; }
        else if (action.kind === 'unknown' && action.programId === CORE) {
          const b = Buffer.from(action.dataHex, 'hex');
          if (b.length !== 20 || b[0] !== 23 || b[1] !== 1 || b[2] !== 4 || b[3]! > 1) invalid('Unsupported Percolator prelude action');
          account = action.accounts[1]?.pubkey; traded = action.accounts[6]?.pubkey;
        }
        if (!account || !traded) continue;
        const counterparty = options.bilateral?.portfolio ?? LP;
        const [taker, other, lp] = await verified(c, [account, counterparty, LP]);
        if (taker) for (const leg of portfolio(taker).legs) if (leg.market !== traded && leg.side !== 0) add(leg.market, account);
        for (const leg of portfolio(other, options.bilateral?.owner).legs) if (leg.side !== 0) add(leg.market, counterparty);
        // Required even when LP's only leg belongs to the traded market.
        const lpState = portfolio(lp);
        if (lpState.legs.some(l => l.market === traded)) add(traded, LP);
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
