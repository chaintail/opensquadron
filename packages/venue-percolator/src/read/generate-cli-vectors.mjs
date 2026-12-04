import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
const require = createRequire(process.cwd() + '/package.json');
const { build } = require('esbuild');
const source = process.env.PERCOLATOR_CLI_SOURCE ?? '/home/claude/code/opensquadron-research/percolator-cli';
const manifest = JSON.parse(readFileSync('packages/venue-percolator/vendor/upstream.json'));
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim() !== manifest.commit) throw new Error('CLI revision mismatch');
for (const [path, expected] of Object.entries(manifest.sourceSha256)) {
  const actual = createHash('sha256').update(readFileSync(resolve(source, path))).digest('hex');
  if (actual !== expected) throw new Error('CLI source hash mismatch: ' + path);
}
const compiledPath = resolve(mkdtempSync(resolve(tmpdir(), 'ven03-cli-')), 'cli.cjs');
await build({ entryPoints: [resolve(source, 'src/lean/parsers.ts')], outfile: compiledPath, nodePaths: [process.cwd() + '/node_modules'], bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
const cli = require(compiledPath);
const raw = JSON.parse(readFileSync('packages/venue-percolator/src/read/fixtures/mainnet.json'));
const pins = await import(process.cwd() + '/packages/venue-percolator/src/pins.ts');
const bytes = key => Buffer.from(raw.accounts[key].data, 'base64');
const lp = cli.parsePortfolio(bytes(pins.PERCOLATOR_LP)), ctx = cli.parseOracleAmmCtx(bytes(pins.PERCOLATOR_AMM_CTX));
const vectors = [];
for (const symbol of ['BTC', 'ETH']) for (const takerIsLong of [false, true]) for (const scenario of ['recorded', 'healthy', 'paused', 'wide-confidence', 'partial-fill', 'unrefreshed']) {
 const m = cli.parseMarket(bytes(pins.PERCOLATOR_MARKETS[symbol]));
 const sl = ctx.slots.find(s => s.marketId === m.marketId);
 const feed = cli.readOracleFeed(sl.feedType, bytes(pins.PERCOLATOR_FEEDS[symbol]), sl.maxFeedAge, { slot: BigInt(raw.slot), unixTs: BigInt(raw.blockTime) }, { feedId: sl.feedId });
 if (scenario === 'wide-confidence') feed.conf = feed.price;
 const q = { mode: 4, takerIsLong, marketId: m.marketId, maxQty: scenario === 'partial-fill' ? sl.maxFillQty * 10n : 100n, markPrice: m.markPrice, maxMoveBps: m.maxMoveBps,
  isRamping: scenario === 'recorded' ? m.adlLong < 1000000000n || m.adlShort < 1000000000n : false,
  feed, slot: BigInt(raw.slot), lpLegFresh: scenario !== 'unrefreshed', rev: '217e27a' };
 let expected;
 try { expected = { quote: cli.oracleAmmQuote({ ...ctx, paused: scenario === 'paused' }, lp, q) }; }
 catch (e) { expected = { errorCode: e.code }; }
 vectors.push({ symbol, scenario, input: q, ...expected });
}
const output = 'packages/venue-percolator/src/read/fixtures/cli-quotes.json';
writeFileSync(output, JSON.stringify({ commit: pins.PERCOLATOR_ROUND.cliCommit, vectors }, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n');
console.log(`vectors=${vectors.length} upstream=dc6bdde successes=${vectors.filter(v => v.quote).length} failures=${vectors.filter(v => v.errorCode).length}`);
