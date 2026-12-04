import type { AccountInfo, Ctx } from '@opensquadron/contracts';
import { PublicKey } from '@solana/web3.js';
import { parseDex, parseMarket, parsePortfolio, parseOracleAmmCtx, readOracleFeed } from '../../vendor/parsers.ts';
import { marketState, portfolioState } from '../../vendor/settlement.ts';
import { ADL_ONE, SIDE, STATUS } from '../../vendor/constants.ts';
import type { Market, Portfolio, OracleAmmCtx } from '../../vendor/parsers.ts';
import * as pins from '../pins.ts';
export const symbols = ['BTC', 'ETH'] as const;
export const addresses = [pins.PERCOLATOR_DEX, ...symbols.map(s => pins.PERCOLATOR_MARKETS[s]), pins.PERCOLATOR_AMM_CTX, pins.PERCOLATOR_LP, ...symbols.map(s => pins.PERCOLATOR_FEEDS[s])];
export function required(a: AccountInfo | null | undefined, address: string, owner?: string): AccountInfo {
  if (!a || a.address !== address || (owner !== undefined && a.owner !== owner) || a.executable) throw new Error(`Missing or mismatched account: ${address}`);
  if (!Number.isSafeInteger(a.slot) || a.slot < 0) throw new Error('Invalid account slot');
  return a;
}
export const data = (a: AccountInfo) => Buffer.from(a.dataB64, 'base64');
export function ramping(m: Pick<Market, 'lastRampSlot' | 'adlLong' | 'adlShort'>, slot: bigint) {
  return (m.lastRampSlot !== 0n && slot >= m.lastRampSlot && slot - m.lastRampSlot <= 150n) || m.adlLong < ADL_ONE || m.adlShort < ADL_ONE;
}
/** Direction is the closing taker's direction; reducing fills never flip AMM inventory. */
export function closePath(m: Market, amm: OracleAmmCtx, lp: Portfolio, slot: bigint, side: 'long' | 'short', qty?: bigint) {
  if (m.status !== STATUS.ACTIVE) return false;
  const leg = lp.legs.find(l => l.marketId === m.marketId), buy = side === 'short';
  const reducing = leg && leg.rawBasis > 0n && leg.side === (buy ? SIDE.LONG : SIDE.SHORT);
  if (reducing && (qty === undefined || qty <= leg.rawBasis)) return true;
  return !amm.paused && !ramping(m, slot);
}
export async function snapshot(c: Ctx, minContextSlot?: number) {
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  const result = await c.rpc.getAccounts(addresses, minContextSlot === undefined ? undefined : { minContextSlot });
  if (result.length !== addresses.length) throw new Error('Incomplete account response');
  const accounts = new Map(addresses.map((key, i) => [key, required(result[i], key)]));
  const account = (key: string, owner?: string) => required(accounts.get(key), key, owner);
  const core = (key: string) => account(key, pins.PERCOLATOR_PROGRAM_ID);
  const dex = parseDex(data(core(pins.PERCOLATOR_DEX)));
  if (dex.quoteMint.toBase58() !== pins.PERCOLATOR_USDC || dex.decimals !== 6) throw new Error('Collateral pin mismatch');
  const amm = parseOracleAmmCtx(data(account(pins.PERCOLATOR_AMM_CTX, pins.PERCOLATOR_MATCHER_ID)));
  if (amm.percolatorProgram?.toBase58() !== pins.PERCOLATOR_PROGRAM_ID) throw new Error('AMM program pin mismatch');
  const lpAccount = core(pins.PERCOLATOR_LP), lp = parsePortfolio(data(lpAccount));
  if (lp.dex.toBase58() !== pins.PERCOLATOR_DEX || lp.matcherCtx.toBase58() !== pins.PERCOLATOR_AMM_CTX) throw new Error('LP binding mismatch');
  const slot = BigInt(Math.max(...[...accounts.values()].map(a => a.slot)));
  if (minContextSlot !== undefined && slot < BigInt(minContextSlot)) throw new Error('Snapshot predates portfolio discovery');
  if ([...accounts.values()].some(a => BigInt(a.slot) !== slot)) throw new Error('Incoherent account snapshot');
  const markets = symbols.map(symbol => {
    const a = core(pins.PERCOLATOR_MARKETS[symbol]), m = parseMarket(data(a));
    if (m.dex.toBase58() !== pins.PERCOLATOR_DEX || m.markPrice <= 0n || m.imBps <= 0n || m.mmBps > m.imBps) throw new Error('Invalid market configuration');
    const feedSlot = amm.slots.find(s => s.marketId === m.marketId);
    if (!feedSlot || feedSlot.feedAccount.toBase58() !== pins.PERCOLATOR_FEEDS[symbol]) throw new Error('Feed pin mismatch');
    const feedAccount = account(pins.PERCOLATOR_FEEDS[symbol], feedSlot.feedOwner.toBase58());
    let feed, feedError: string | undefined;
    try { feed = readOracleFeed(feedSlot.feedType, data(feedAccount), feedSlot.maxFeedAge, { slot, unixTs: BigInt(Math.floor(c.now / 1000)) }, feedSlot.pinFeedId ? { feedId: feedSlot.feedId } : undefined); }
    catch (e) { feedError = e instanceof Error ? e.message : String(e); }
    const stale = !feed || m.lastOracleSlot > slot || slot - m.lastOracleSlot > m.maxStaleness;
    return { symbol, account: a, market: m, state: marketState(a.address, data(a)), feedSlot, feed, feedError, stale };
  });
  if (new Set(markets.map(m => m.market.marketId.toString())).size !== symbols.length) throw new Error('Duplicate market ids');
  for (const leg of lp.legs) if (!markets.some(m => m.account.address === leg.market.toBase58() && m.market.marketId === leg.marketId)) throw new Error('Unknown LP leg');
  return { markets, amm, lp, lpState: portfolioState(lpAccount.address, data(lpAccount)), slot };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export const ownerKey = (owner: string) => new PublicKey(owner).toBase58();
