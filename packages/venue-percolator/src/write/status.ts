import type { AccountInfo, PerpsVenue } from '@opensquadron/contracts';
import pinnedRound from './round.json' with { type: 'json' };
import { ADAPTER, AMM_CTX, CORE, DEX, DEX_VAULT, LOADER, LP, MARKETS, MATCHER, PROGRAM_SLOTS, PYTH, SYSTEM, TOKEN, USDC, addressAt } from './wire.ts';
import { bytes, market, portfolio, programData } from './state.ts';
import { STATUS } from '../../vendor/constants.ts';

/** The reason when every pinned Round 4 market is resolved: nothing opens or closes there. */
export const PERCOLATOR_MARKETS_CLOSED = 'Percolator markets are resolved';

export interface StatusOptions {
  bilateral?: { portfolio: string; owner: string };
  /** Optional proof/gates/p1.json reader (browser-safe; caller supplies I/O). */
  readGateFile?: (path: string) => Promise<string | null>;
  /** Optional already-parsed proof/gates/p1.json object. */
  gate?: unknown;
}

const GATE_PATH = 'proof/gates/p1.json';
const pins = { core: CORE, matcher: MATCHER, adapter: ADAPTER, dex: DEX, dexVault: DEX_VAULT, lp: LP, context: AMM_CTX, usdc: USDC,
  btc: MARKETS.BTC.address, eth: MARKETS.ETH.address, btcFeed: MARKETS.BTC.feed, ethFeed: MARKETS.ETH.feed };
function sameRound(value: unknown): boolean {
  try {
    const r = value as typeof pinnedRound;
    return r.round === 4 && r.commit === pinnedRound.commit && r.percolator === CORE && r.oracleAdapter === ADAPTER && r.dex === DEX && r.usdc === USDC &&
      r.ammVault.matcherProgram === MATCHER && r.ammVault.ctx === AMM_CTX && r.ammVault.lpPortfolio === LP &&
      Object.entries(MARKETS).every(([symbol, m]) => r.ammVault.markets.some(x => x.symbol === symbol && x.market === m.address && x.feedAccount === m.feed));
  } catch { return false; }
}
function feedOld(a: AccountInfo | null | undefined, now: number): boolean {
  if (!a || a.owner !== PYTH || a.executable) throw new Error('Feed owner mismatch');
  const b = Buffer.from(a.dataB64, 'base64');
  if (b.length < 133 || b.subarray(0, 8).toString('hex') !== '22f123639d7ef4cd' || b[40] !== 1) throw new Error('Feed layout mismatch');
  const age = BigInt(Math.floor(now / 1000)) - b.readBigInt64LE(93);
  if (age < 0n) throw new Error('Feed time is in the future');
  return age > 60n;
}
function validateGateObject(value: unknown): string[] {
  const prefix = `G-P1 (${GATE_PATH})`;
  if (value === null || value === undefined) return [`${prefix}: gate evidence is missing`];
  if (typeof value !== 'object' || Array.isArray(value)) return [`${prefix}: gate evidence must be an object`];
  const record = value as Record<string, unknown>;
  if (record.gate !== 'G-P1') return [`${prefix}: gate identity does not match`];
  if (record.kind === 'simulation') return [`${prefix}: simulation evidence cannot enable trading`];
  if (record.status !== 'pass' && record.status !== 'fail' && record.status !== 'skipped') {
    return [`${prefix}: expected status pass, fail or skipped`];
  }
  if (record.status === 'pass') return [];
  const detail = typeof record.reason === 'string' && record.reason.trim() ? ` — ${record.reason}` : '';
  return [`${prefix}: ${record.status}${detail}`];
}
async function gateReasons(options: StatusOptions): Promise<string[]> {
  if (options.readGateFile) {
    const prefix = `G-P1 (${GATE_PATH})`;
    let text: string | null;
    try { text = await options.readGateFile(GATE_PATH); } catch { return [`${prefix}: gate evidence could not be read`]; }
    if (text === null) return [`${prefix}: gate evidence is missing`];
    try { return validateGateObject(JSON.parse(text)); } catch { return [`${prefix}: gate evidence is invalid JSON`]; }
  }
  if (options.gate !== undefined) return validateGateObject(options.gate);
  return [];
}
export function createStatus(round: unknown = pinnedRound, options: StatusOptions = {}): PerpsVenue['status'] {
  const roundMatches = sameRound(round);
  const bilateral = options.bilateral ? { ...options.bilateral } : undefined;
  return async c => {
    const reasons: string[] = [];
    let closePath = false;
    if (!roundMatches) reasons.push('Round file differs from the pinned Round 4 deployment');
    try {
      const programs = Object.keys(PROGRAM_SLOTS);
      const addresses = [
        DEX, DEX_VAULT, LP, AMM_CTX, ...Object.values(MARKETS).map(m => m.address),
        ...programs, ...programs.map(programData),
        ...(bilateral ? [bilateral.portfolio] : []),
      ];
      const accounts = await c.rpc.getAccounts(addresses);
      if (accounts.length !== addresses.length || accounts.some((a, i) => a && a.address !== addresses[i])) throw new Error('Account order mismatch');
      const [dex, vault, lp, ctx, btc, eth] = accounts;
      // Settled markets come first: the market maker's portfolio may already be closed, and nothing trades either way.
      if ([btc, eth].every(a => market(a).status === STATUS.RESOLVED)) throw new Error(PERCOLATOR_MARKETS_CLOSED);
      const d = bytes(dex, CORE, 208, 0x58454450);
      if (addressAt(d, 40) !== USDC || addressAt(d, 72) !== DEX_VAULT) throw new Error('DEX pins differ');
      const token = bytes(vault, TOKEN, 165);
      if (addressAt(token, 0) !== USDC || addressAt(token, 32) !== DEX_VAULT || token[108] !== 1) throw new Error('DEX vault pin differs');
      if (portfolio(lp).matcher !== AMM_CTX) throw new Error('LP matcher context differs');
      const amm = bytes(ctx, MATCHER, 1744, 0x5445524d);
      if (addressAt(amm, 304) !== CORE || amm[201] !== 2) throw new Error('AMM program or market pins differ');
      for (const [n, m] of Object.values(MARKETS).entries()) {
        const offset = 336 + 176 * n;
        if (amm[offset] !== 1 || addressAt(amm, offset + 40) !== m.feed || addressAt(amm, offset + 72) !== PYTH) throw new Error('AMM feed pins differ');
      }
      for (let n = 0; n < programs.length; n++) {
        const p = accounts[6 + n], pd = accounts[6 + programs.length + n], program = programs[n]!;
        if (!p || p.owner !== LOADER || !p.executable || !pd || pd.owner !== LOADER || pd.executable) throw new Error('Deployment metadata missing');
        const pb = Buffer.from(p.dataB64, 'base64'), db = Buffer.from(pd.dataB64, 'base64');
        if (pb.length !== 36 || pb.readUInt32LE(0) !== 2 || addressAt(pb, 4) !== programData(program) || db.length < 45 || db.readUInt32LE(0) !== 3 || db.readBigUInt64LE(4) !== PROGRAM_SLOTS[program]) throw new Error('Program deployment changed');
      }
      if (bilateral) {
        const cp = portfolio(accounts.at(-1), bilateral.owner);
        if (cp.matcher !== SYSTEM) throw new Error('Bilateral counterparty portfolio must not have a bound matcher');
        // Bilateral op 11 trades directly between portfolios and bypasses the AMM matcher/ramp refusal.
        closePath = [btc, eth].every(a => {
          const m = market(a), slot = BigInt(a!.slot);
          return m.status === 0 && m.mark > 0n && slot >= m.oracleSlot && slot - m.oracleSlot <= m.maxStaleness;
        });
        if (!closePath) reasons.push('Bilateral close path requires active markets with fresh oracles');
      } else {
        closePath = amm[200] === 0 && [btc, eth].every(a => {
          const m = market(a), slot = BigInt(a!.slot);
          return m.status === 0 && m.adlLong >= 1_000_000_000n && m.adlShort >= 1_000_000_000n &&
            (m.ramp === 0n || slot < m.ramp || slot - m.ramp > 150n) && slot >= m.oracleSlot && slot - m.oracleSlot <= m.maxStaleness;
        });
        if (!closePath) reasons.push('AMM has no verified round-trip close path');
      }
      const feeds = Object.values(MARKETS).map(m => m.feed);
      const first = await c.rpc.getAccounts(feeds);
      if (first.some((a, i) => a && a.address !== feeds[i])) throw new Error('Feed account order mismatch');
      const old = first.map(a => feedOld(a, c.now));
      if (first.length !== 2) throw new Error('Feed accounts missing');
      if (old.some(Boolean)) {
        const second = await c.rpc.getAccounts(feeds);
        if (second.length !== 2) throw new Error('Feed accounts missing');
        if (second.some((a, i) => a && a.address !== feeds[i])) throw new Error('Feed account order mismatch');
        if (second.some((a, i) => old[i] && feedOld(a, c.now))) reasons.push('Price feed older than 60 seconds on two reads');
      }
    } catch (error) { reasons.push(error instanceof Error ? error.message : 'Venue state unavailable'); closePath = false; }
    reasons.push(...await gateReasons(options));
    return { ok: reasons.length === 0, tradable: reasons.length === 0 && closePath, closePath, reasons, pins: { ...pins } };
  };
}
export const status = createStatus();
