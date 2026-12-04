/** Optional, read-only public mainnet probe; never part of the offline test command. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { SolanaRpc } from '@opensquadron/solana';
import { createPercolatorReader } from './index.ts';
import { snapshot } from './state.ts';

const allowed = new Set(['getMultipleAccounts', 'getProgramAccounts']);
const publicEndpoint = 'https://api.mainnet-beta.solana.com/';
const readonlyFetch: typeof fetch = (url, init) => {
  assert.equal(String(url), publicEndpoint);
  const body: unknown = JSON.parse(String(init?.body));
  const batch = Array.isArray(body) ? body : [body];
  assert.ok(batch.every((r: { method: string }) => allowed.has(r.method)), 'Read-only RPC method required');
  return fetch(url, init);
};
const rpc = new SolanaRpc([publicEndpoint], { fetch: readonlyFetch, retries: 0, timeoutMs: 10000 });
const c = { rpc, now: Date.now() }, reader = createPercolatorReader();
const result: Record<string, unknown> = { observedAt: c.now, instrument: 'Read-only public mainnet RPC', endpoint: publicEndpoint };
let failure: unknown;
try {
  const s = await snapshot(c);
  result.slot = s.slot.toString();
  result.markets = s.markets.map(m => ({ symbol: m.symbol, address: m.account.address, markAtoms: m.market.markPrice.toString(), adlLong: m.market.adlLong.toString(), adlShort: m.market.adlShort.toString() }));
  result.lp = { owner: s.lp.owner.toBase58(), capitalAtoms: s.lp.capital.toString(), legs: s.lp.legs.map(l => ({ side: l.side, market: l.market.toBase58(), rawBasis: l.rawBasis.toString() })) };
  const positions = await reader.positions(c, s.lp.owner.toBase58());
  assert.ok(positions.every(p => p.owner === s.lp.owner.toBase58()));
  assert.ok(positions.length >= s.lp.legs.filter(l => l.side !== 0 && l.rawBasis > 0n).length);
  result.positions = positions;
  result.status = await reader.status(c);
  result.outcome = 'PASS';
} catch (e) {
  failure = e;
  result.outcome = 'FAIL';
  result.error = e instanceof Error ? e.message : String(e);
  result.cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : undefined;
}
const bytes = JSON.stringify(result, null, 2) + '\n';
const output = new URL('./evidence/live.json', import.meta.url);
await writeFile(output, bytes);
console.log(`${result.outcome} sha=${createHash('sha256').update(bytes).digest('hex')} receipt=${output.pathname}`);
if (failure) process.exitCode = 1;
