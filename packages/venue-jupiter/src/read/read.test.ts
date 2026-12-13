import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { add, compare, subtract } from '@opensquadron/risk';
import { RATE, cumulativeInterest, exact, fees } from './math.ts';
import { PerpMarketSchema, PerpPositionSchema, PerpQuoteSchema, VenueStatusSchema } from '@opensquadron/contracts';
import type { AccountInfo } from '@opensquadron/contracts';
import { createJupiterReader, JUPITER_POOL, JUPITER_CUSTODIES } from './index.ts';
import { decodeCustody, decodePool, decodePosition, decodePrice } from './accounts.ts';
import { context, edit, recording } from './acceptance-inputs.ts';
const reader = createJupiterReader();

test('pinned recording hashes match', () => {
  const pins = JSON.parse(readFileSync(new URL('fixtures/integrity.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const [file, hash] of Object.entries(pins))
    assert.equal(createHash('sha256').update(readFileSync(new URL(`fixtures/${file}`, import.meta.url))).digest('hex'), hash, file);
});
test('decodes all six current custodies and the three 2024 vault-owned Position accounts', () => {
  assert.equal(recording.vault, '7LdHT9DUys31vKLPUum9UkiyeKUTRdqNRDFyXRoPq5RX');
  assert.equal(PublicKey.isOnCurve(new PublicKey(recording.vault).toBytes()), false);
  assert.deepEqual(decodePool(recording.accounts[JUPITER_POOL]!).custodies, recording.custodies);
  assert.equal(recording.custodies.length, 6);
  for (const a of recording.custodies) {
    const c = decodeCustody(recording.accounts[a]!);
    assert.equal(c.pool, JUPITER_POOL);
    if (Object.values(JUPITER_CUSTODIES).some(pin => pin === a))
      assert.ok(decodePrice(recording.accounts[c.dovesAgOracle]!).price > 0n);
  }
  const positions = recording.positionAddresses.filter(a => recording.accounts[a]).map(a => decodePosition(recording.accounts[a]!));
  assert.equal(positions.length, 3);
  for (const p of positions) { assert.equal(p.owner, recording.vault); assert.equal(p.side, 'short'); assert.equal(p.sizeUsd, 0n); }
});
test('current decoder values agree with an independent on-chain IDL walker', () => {
  const idl = JSON.parse(readFileSync(new URL('fixtures/onchain-idl.json', import.meta.url), 'utf8'));
  function decode(a: AccountInfo, kind: string): Record<string, unknown> {
    const b = Buffer.from(a.dataB64, 'base64'); let offset = 8;
    function walk(t: any): any {
      if (typeof t === 'string') {
        const start = offset;
        if (t === 'publicKey') { offset += 32; return new PublicKey(b.subarray(start, offset)).toBase58(); }
        if (t === 'string') { const length = b.readUInt32LE(offset); offset += 4 + length; return b.subarray(start + 4, offset).toString(); }
        const size = ({ u8: 1, bool: 1, u32: 4, f32: 4, u64: 8, i64: 8, u128: 16 } as Record<string, number>)[t];
        if (!size) throw new Error(`Unsupported IDL type: ${t}`);
        offset += size;
        if (t === 'f32') return b.readFloatLE(start);
        if (t === 'bool') return b[start] === 1;
        if (t === 'u8') return b[start];
        if (t === 'u32') return b.readUInt32LE(start);
        if (t === 'i64') return b.readBigInt64LE(start);
        if (t === 'u128') return b.readBigUInt64LE(start) + (b.readBigUInt64LE(start + 8) << 64n);
        return b.readBigUInt64LE(start);
      }
      if (t.defined) return walk(idl.types.find((a: any) => a.name === t.defined).type);
      if (t.array) return Array.from({ length: t.array[1] }, () => walk(t.array[0]));
      if (t.vec) { const count = b.readUInt32LE(offset); offset += 4; return Array.from({ length: count }, () => walk(t.vec)); }
      if (t.kind === 'enum') return t.variants[b[offset++]!]!.name;
      if (t.kind === 'struct') return Object.fromEntries(t.fields.map((f: any) => [f.name, walk(f.type)]));
      throw new Error('Unsupported IDL layout');
    }
    return walk(idl.accounts.find((a: any) => a.name === kind).type);
  }
  for (const address of recording.custodies) {
    const a = recording.accounts[address]!, c = decodeCustody(a), oracle = decode(a, 'Custody');
    for (const field of ['mint', 'decimals', 'isStable', 'pricing', 'assets', 'fundingRateState', 'jumpRateState',
      'increasePositionBps', 'decreasePositionBps', 'maxPositionSizeUsd', 'dovesOracle', 'priceImpactBuffer',
      'debt', 'borrowLendInterestsAccured', 'minInterestFeeBps', 'minInterestFeeGracePeriodSeconds'] as const)
      assert.deepEqual(c[field], oracle[field], `${address}:${field}`);
  }
});
test('reader returns contract-valid markets, negative borrow carry, and a short quote', async () => {
  const c = context(), markets = await reader.markets(c);
  assert.equal(markets.length, 3);
  for (const m of markets) {
    PerpMarketSchema.parse(m); assert.equal(m.mark.endpoint, recording.endpoint); assert.equal(m.mark.stale, false);
    assert.ok(m.carryAprPct.value.startsWith('-')); assert.equal(m.feeBps, 6);
  }
  const q = await reader.quote(c, { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 100 });
  PerpQuoteSchema.parse(q); assert.ok(BigInt(q.limitPrice.replace('.', '')) > 0n);
  assert.equal(q.request.notionalUsd, '11'); assert.ok(q.warnings.some(w => w.includes('Minimum')));
  const status = await reader.status(c); VenueStatusSchema.parse(status); assert.equal(status.ok, true); assert.equal(status.tradable, true);
  const usdt = decodeCustody(recording.accounts[JUPITER_CUSTODIES.USDT]!);
  assert.ok(decodePrice(recording.accounts[usdt.dovesAgOracle]!).timestamp * 1000n < BigInt(c.now - 60000));
});
test('historical zero positions are filtered without using unbounded program-account scans', async () => {
  assert.deepEqual(await reader.positions(context(), recording.vault), []);
});
test('an empty vault has a read time without an invented oracle observation', async () => {
  const evidence = await reader.positionsWithEvidence(context(), recording.vault);
  assert.deepEqual(evidence, { positions: [], observedAt: recording.observedAt });
});
test('every market exposes unknown minima and distinct long, USDC short and USDT short terms', async () => {
  for (const m of await reader.markets(context())) {
    const market = decodeCustody(recording.accounts[JUPITER_CUSTODIES[m.symbol]]!);
    assert.deepEqual(m.minCollateral, { state: 'unknown' });
    assert.equal(m.minCollateralUsd, '0');
    assert.equal(m.sides?.length, 3);
    const [long, usdc, usdt] = m.sides!;
    for (const [terms, address] of [[long!, market.address], [usdc!, JUPITER_CUSTODIES.USDC], [usdt!, JUPITER_CUSTODIES.USDT]] as const) {
      const backing = decodeCustody(recording.accounts[address]!);
      assert.deepEqual(terms.collateral, { mint: backing.mint, decimals: backing.decimals });
      assert.deepEqual(terms.minCollateral, { state: 'unknown' });
      assert.equal(terms.feeBps, m.feeBps);
      assert.equal(terms.carryAprPct.endpoint, recording.endpoint);
      assert.equal(terms.carryAprPct.sourceAt, Number(decodePrice(recording.accounts[backing.dovesAgOracle]!).timestamp) * 1000);
    }
    assert.equal(long!.side, 'long'); assert.equal(long!.maxSizeBasis, 'configured'); assert.equal(long!.active, true);
    assert.equal(usdc!.side, 'short'); assert.equal(usdc!.maxSizeBasis, 'remaining');
    assert.equal(usdc!.maxSizeUsd, m.maxSizeUsd); assert.equal(usdc!.active, m.active);
    assert.equal(usdc!.carryAprPct.value, m.carryAprPct.value);
    assert.equal(usdt!.side, 'short'); assert.equal(usdt!.maxSizeBasis, 'remaining');
    assert.equal(usdt!.carryAprPct.stale, true); assert.equal(usdt!.active, false);
  }
});
test('side capacity uses configured long caps and remaining short caps, with collateral-specific permissions', async () => {
  const sol = recording.accounts[JUPITER_CUSTODIES.SOL]!, usdc = recording.accounts[JUPITER_CUSTODIES.USDC]!;
  // Borsh pricing caps at 183/191, increase permission at 202, and aggregate shorts at 246.
  const capped = edit(sol, b => {
    b.writeBigUInt64LE(1_000_000n, 183); b.writeBigUInt64LE(2_000_000n, 191); b.writeBigUInt64LE(1_500_000n, 246);
  });
  const disabled = edit(usdc, b => { b[202] = 0; });
  const m = (await reader.markets(context({ ...recording.accounts, [sol.address]: capped, [usdc.address]: disabled })))[0]!;
  PerpMarketSchema.parse(m);
  assert.equal(m.sides![0]!.maxSizeUsd, '1'); assert.equal(m.sides![0]!.active, true);
  assert.equal(m.sides![1]!.maxSizeUsd, '0.5'); assert.equal(m.sides![1]!.active, false);
  assert.equal(m.active, false);
  // Recorded USDT liquidity is one raw token unit, worth less than one USD6 unit.
  assert.equal(m.sides![2]!.maxSizeUsd, '0');
});
test('projects an open vault-owned short in the contract shape', async () => {
  const address = recording.positionAddresses[1]!, collateral = decodeCustody(recording.accounts[JUPITER_CUSTODIES.USDC]!);
  const account = edit(recording.accounts[address]!, b => {
    b.writeBigUInt64LE(100000000n, 153); b.writeBigUInt64LE(5000000000n, 161); b.writeBigUInt64LE(1000000000n, 169);
    const n = collateral.fundingRateState.cumulativeInterestRate;
    b.writeBigUInt64LE(n & ((1n << 64n) - 1n), 185); b.writeBigUInt64LE(n >> 64n, 193);
  });
  const p = (await reader.positions(context({ ...recording.accounts, [address]: account }), recording.vault))[0]!;
  PerpPositionSchema.parse(p); assert.equal(p.side, 'short'); assert.equal(p.sizeBase, '50'); assert.equal(p.owner, recording.vault);
  assert.equal(p.notionalUsd, '5000'); assert.equal(p.entryPrice, '100'); assert.equal(p.collateralUsd, '1000');
});
test('the vault owes accrued interest once and pays the close fee only when it closes', async () => {
  const address = recording.positionAddresses[1]!;
  const usdc = decodeCustody(recording.accounts[JUPITER_CUSTODIES.USDC]!);
  const market = decodeCustody(recording.accounts[JUPITER_CUSTODIES.SOL]!);
  const at = BigInt(Math.floor(recording.observedAt / 1000));
  for (const rate of [0n, RATE / 100n]) {
    const snapshot = usdc.fundingRateState.cumulativeInterestRate - rate;
    // 5000 USD, in microdollars, is exactly 5 times the funding-rate denominator.
    const expected = exact(5n * (cumulativeInterest(usdc, at) - snapshot));
    const account = edit(recording.accounts[address]!, bytes => {
      // A short opened at $1 is deeply underwater in the recording. Its reported equity stays signed.
      bytes.writeBigUInt64LE(1_000_000n, 153);
      bytes.writeBigUInt64LE(5_000_000_000n, 161);
      bytes.writeBigUInt64LE(1_000_000_000n, 169);
      bytes.writeBigUInt64LE(snapshot & ((1n << 64n) - 1n), 185);
      bytes.writeBigUInt64LE(snapshot >> 64n, 193);
    });
    const [row] = await reader.positions(context({ ...recording.accounts, [address]: account }), recording.vault);
    assert.ok(row);
    PerpPositionSchema.parse(row);
    assert.equal(row.accruedFeesUsd, expected);
    assert.equal(row.closeFeeUsd, exact(fees(market, 5_000_000_000n, false, at).feeUsd));
    assert.ok(compare(row.closeFeeUsd!, '0') > 0);
    assert.equal(row.equityUsd, subtract(add(row.collateralUsd, row.unrealizedPnlUsd), expected));
    assert.ok(compare(row.equityUsd!, '0') < 0);
    assert.equal(row.health, '0');
  }
});
test('one position read exposes the collateral mint and oldest contributing feed without a second RPC pass', async () => {
  const address = recording.positionAddresses[1]!;
  const collateral = decodeCustody(recording.accounts[JUPITER_CUSTODIES.USDC]!);
  const market = decodeCustody(recording.accounts[JUPITER_CUSTODIES.SOL]!);
  const account = edit(recording.accounts[address]!, b => {
    b.writeBigUInt64LE(100_000_000n, 153);
    b.writeBigUInt64LE(5_000_000_000n, 161);
    b.writeBigUInt64LE(1_000_000_000n, 169);
    const n = collateral.fundingRateState.cumulativeInterestRate;
    b.writeBigUInt64LE(n & ((1n << 64n) - 1n), 185);
    b.writeBigUInt64LE(n >> 64n, 193);
  });
  const accounts = { ...recording.accounts, [address]: account };
  const c = context(accounts);
  let batches = 0;
  const original = c.rpc.getAccounts;
  c.rpc.getAccounts = async (keys, options) => { batches++; return original(keys, options); };
  const result = await reader.positionsWithEvidence(c, recording.vault);
  assert.equal(batches, 3);
  assert.equal(result.observedAt, recording.observedAt);
  const marks = [market, collateral].map(row => Number(decodePrice(accounts[row.dovesAgOracle]!).timestamp * 1000n));
  assert.equal(result.sourceAt, Math.min(...marks));
  assert.equal(result.positions[0]?.collateralMint, collateral.mint);
  assert.deepEqual(result.positions, (await reader.positions(context(accounts), recording.vault))
    .map(position => ({ ...position, collateralMint: collateral.mint })));
  await assert.rejects(reader.positionsWithEvidence({ ...context(accounts), now: Math.max(...marks) - 1 },
    recording.vault), /stale/);
  await assert.rejects(reader.positionsWithEvidence({ ...context(accounts), now: c.now + 3_600_000 },
    recording.vault), /stale/);
});
test('stale and future oracle readings disable markets and reject quotes', async () => {
  const c = context(); c.now += 3600_000;
  assert.equal((await reader.markets(c)).every(m => !m.active && m.mark.stale), true);
  assert.equal((await reader.markets(c)).every(m => m.sides!.every(side => !side.active && side.carryAprPct.stale)), true);
  await assert.rejects(reader.quote(c, { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 100 }), /stale/);
  assert.equal((await reader.status(c)).tradable, false);
  c.now = 0; assert.equal((await reader.markets(c)).every(m => m.mark.stale), true);
});
test('refuses exceeded caps, excess leverage, invalid amounts, and a zero price band', async () => {
  const r = { symbol: 'SOL' as const, side: 'short' as const, notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 100 };
  await assert.rejects(reader.quote(context(), { ...r, notionalUsd: '100000000' }), /capacity/);
  await assert.rejects(reader.quote(context(), { ...r, collateralUsd: '0.001' }), /leverage/);
  await assert.rejects(reader.quote(context(), { ...r, notionalUsd: '0' }), /positive/);
  await assert.rejects(reader.quote(context(), { ...r, maxSlippageBps: 10000 }), /band/);
});
test('fails closed on missing custody, substituted account, invalid owner, corrupt discriminator, and truncation', async () => {
  const a = recording.accounts[JUPITER_CUSTODIES.SOL]!;
  assert.throws(() => decodeCustody({ ...a, owner: JUPITER_POOL }), /Invalid/);
  assert.throws(() => decodeCustody(edit(a, b => { b[0] = 0; })), /Invalid/);
  assert.throws(() => decodeCustody({ ...a, dataB64: Buffer.from(a.dataB64, 'base64').subarray(0, 100).toString('base64') }), /Truncated/);
  const missing = { ...recording.accounts }; delete missing[JUPITER_CUSTODIES.SOL];
  assert.equal((await reader.status(context(missing))).ok, false);
  const swapped = { ...recording.accounts, [a.address]: { ...a, address: JUPITER_CUSTODIES.BTC } };
  await assert.rejects(reader.markets(context(swapped)), /mismatched/);
});
test('validates Position PDA, owner, bump, pool and side before projecting', () => {
  const a = recording.accounts[recording.positionAddresses[1]!]!;
  assert.throws(() => decodePosition({ ...a, address: JUPITER_POOL }), /PDA/);
  assert.throws(() => decodePosition(edit(a, b => { b[209] = 0; })), /PDA/);
  assert.throws(() => decodePosition(edit(a, b => { b[152] = 3; })), /side/);
});

test('aggregate oracle mint mismatch is a hard read failure', async () => {
  const custody = decodeCustody(recording.accounts[JUPITER_CUSTODIES.SOL]!);
  const a = recording.accounts[custody.dovesAgOracle]!;
  const invalid = edit(a, b => { b.fill(0, 8, 40); });
  await assert.rejects(reader.markets(context({ ...recording.accounts, [a.address]: invalid })), /mint mismatch/);
});
