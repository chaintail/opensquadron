/** Exercise the read-entry browser bundle without Node Buffer/process. RPC values are recorded bytes. */
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const recording = JSON.parse(readFileSync(new URL('../fixtures/mainnet.json', import.meta.url), 'utf8'));
const bundle = await build({ entryPoints: [fileURLToPath(new URL('../index.ts', import.meta.url))],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'Jupiter', write: false });
const code = bundle.outputFiles[0].text;
const sandbox = { atob, btoa, TextEncoder, TextDecoder, console, setTimeout, clearTimeout, crypto: globalThis.crypto };
runInNewContext(code, sandbox, { timeout: 10000 });
assert.equal(sandbox.Buffer, undefined);
assert.equal(sandbox.process, undefined);
const c = { now: recording.observedAt, rpc: { endpoint: recording.endpoint,
  getAccount: async a => recording.accounts[a] ?? null,
  getAccounts: async addresses => addresses.map(a => recording.accounts[a] ?? null) } };
const reader = sandbox.Jupiter.createJupiterReader();
const markets = await reader.markets(c);
assert.equal(markets.length, 3);
assert.equal(markets.every(m => m.active), true);
assert.equal(markets.every(m => m.minCollateral.state === 'unknown' && m.sides.length === 3), true);
assert.equal(markets.every(m => m.sides[0].maxSizeBasis === 'configured'
  && m.sides[1].maxSizeBasis === 'remaining' && m.sides[1].active
  && m.sides[2].carryAprPct.stale && !m.sides[2].active), true);
const quote = await reader.quote(c, { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 100 });
assert.equal(quote.venue, 'jupiter');
assert.equal((await reader.positions(c, recording.vault)).length, 0);
assert.equal((await reader.status(c)).tradable, true);
console.log(`PASS browser scope=read-entry methods=4 Buffer=absent process=absent sha=${createHash('sha256').update(code).digest('hex')}`);
