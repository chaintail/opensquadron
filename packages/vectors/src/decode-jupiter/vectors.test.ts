import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import anchor from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import { DecodedActionSchema, IxSchema } from '@opensquadron/contracts';
import type { DecodeFile } from './corpus.ts';
import { OWNER } from './corpus.ts';
import { generate, outputDirectory } from './generate.ts';
import {
  CUSTODIES, DECREASE, INCREASE, PROGRAM, USDC, USDC_CUSTODY, anchorParameters,
  coder, coderIdl, encode, legacy, publishedIdl, publishedIdlBytes, requestAddress, sha256,
} from './oracle.ts';
import type { Parameters } from './oracle.ts';

const read = async (): Promise<DecodeFile> => JSON.parse(await readFile(new URL('ix.json', outputDirectory), 'utf8')) as DecodeFile;

test('Jupiter corpus regenerates byte for byte offline', async () => {
  assert.deepEqual(await generate(true), {
    files: 2, cases: 12, sha: sha256(await readFile(new URL('manifest.json', outputDirectory))),
  });
});

test('manifest pins the published IDL, Anchor version, file hash and case count', async () => {
  const manifestBytes = await readFile(new URL('manifest.json', outputDirectory));
  const manifest = JSON.parse(manifestBytes.toString());
  assert.equal(encode(manifest), manifestBytes.toString());
  assert.equal(manifest.format, 'vectors-decode-v1');
  assert.equal(manifest.network, 'offline');
  assert.equal(manifest.programId, PROGRAM);
  assert.equal(manifest.oracle.version, createRequire(import.meta.url)('@coral-xyz/anchor/package.json').version);
  assert.equal(manifest.oracle.idlAccount, '38GK1i4cQPAxqrbfKX4RRMNfXpKRn5PgLFHVJeXm1C8Y');
  assert.equal(manifest.oracle.slot, 477340479);
  assert.equal(manifest.oracle.recordingSha256, sha256(publishedIdlBytes));
  assert.equal(publishedIdl.idlSha256, '1d90a653a1cc88bddb7c5876acee52d3f26c6b1e3306e0833234020dc6f7d653');
  assert.equal(manifest.oracle.idlSha256, publishedIdl.idlSha256);
  assert.equal(manifest.oracle.accountSha256, publishedIdl.accountSha256);
  assert.equal(publishedIdl.snapshot.sha256, '036c4536040c9128c53d8f3555291b5c6a027cdd4d840a651a5c860256dc4644');
  assert.equal(legacy.instructions.length, 59);
  const bytes = await readFile(new URL('ix.json', outputDirectory));
  const document = await read();
  assert.deepEqual(Object.keys(manifest.files), ['ix.json']);
  assert.deepEqual(manifest.files['ix.json'], { sha256: sha256(bytes), bytes: bytes.length, cases: document.cases.length });
  assert.equal(encode(document), bytes.toString());
  assert.equal(document.format, manifest.format);
  assert.equal(document.programId, PROGRAM);
  assert.equal(new Set(document.cases.map(c => c.name)).size, document.cases.length);
});

// This is a wire-layout instrument independent of Anchor's Borsh implementation.
// Values stay raw strings and bigint; counters and USD6 never pass through Number.
function u64(raw: string): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(raw)); return b; }
function wire(increase: boolean, p: Parameters): Buffer {
  const optionU64 = p.jupiterMinimumOut === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(p.jupiterMinimumOut)]);
  return Buffer.concat([
    Buffer.from(increase ? [184, 85, 199, 24, 105, 171, 156, 56] : [74, 198, 195, 86, 193, 99, 1, 79]),
    ...(increase ? [u64(p.sizeUsdDelta), u64(p.collateralTokenDelta!), Buffer.from([2])] : [u64(p.collateralUsdDelta!), u64(p.sizeUsdDelta)]),
    u64(p.priceSlippage), optionU64,
    ...(increase ? [] : [p.entirePosition === null ? Buffer.from([0]) : Buffer.from([1, p.entirePosition ? 1 : 0])]),
    u64(p.counter),
  ]);
}

test('Anchor bytes equal independently serialized request layouts for every parameter', async () => {
  for (const c of (await read()).cases) {
    const increase = c.parameters.instruction === INCREASE;
    const bytes = Buffer.from(c.input.dataB64, 'base64');
    assert.deepEqual(bytes, wire(increase, c.parameters.params), c.name);
    assert.equal(bytes.length, increase ? 42 : 43, c.name);
    const decoded = coder.decode(bytes);
    assert(decoded, c.name);
    assert.equal(decoded.name, c.parameters.instruction, c.name);
    const decodedParams = (decoded.data as { params: Record<string, unknown> }).params;
    const plain = Object.fromEntries(Object.entries(decodedParams).map(([name, value]) => [name,
      anchor.BN.isBN(value) ? value.toString(10) : name === 'side' ? Object.keys(value as object)[0] : value]));
    assert.deepEqual(plain, c.parameters.params, c.name);
  }
});

test('Anchor instruction factory reproduces all sixteen ordered account metas and data', async () => {
  // All accounts are supplied explicitly. Even an accidental fetch fails here.
  const connection = new Proxy({}, { get() { throw new Error('Network access is forbidden in vector tests'); } });
  const program = new anchor.Program(coderIdl, { connection } as unknown as anchor.Provider);
  for (const c of (await read()).cases) {
    const definition = legacy.instructions.find(ix => ix.name === c.parameters.instruction)!;
    const accounts = Object.fromEntries(definition.accounts.map((account, index) => [account.name, new PublicKey(c.input.keys[index]!.pubkey)]));
    const builder = program.methods[c.parameters.instruction];
    assert(builder);
    const params = anchorParameters(c.parameters.params);
    // Program camel-cases enum variant names in its IDL; the raw coder keeps
    // the original published `Short` spelling.
    if (c.parameters.params.side) params.side = { short: {} };
    const actual = await builder(params).accountsStrict(accounts).instruction();
    assert.equal(actual.programId.toBase58(), c.input.programId, c.name);
    assert.equal(actual.data.toString('base64'), c.input.dataB64, c.name);
    assert.deepEqual(actual.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })), c.input.keys, c.name);
    assert.equal(c.input.keys.length, 16, c.name);
    assert.deepEqual(c.input.keys.flatMap((key, index) => key.isSigner ? [index] : []), [0], c.name);
    assert.deepEqual(c.input.keys.flatMap((key, index) => key.isWritable ? [index] : []),
      c.parameters.instruction === INCREASE ? [0, 1, 4, 5, 6] : [0, 1, 5, 6], c.name);
    assert.equal(c.input.keys[7]!.pubkey, CUSTODIES[c.parameters.symbol]);
    assert.equal(c.input.keys[8]!.pubkey, USDC_CUSTODY);
    assert.equal(c.input.keys[9]!.pubkey, USDC);
    assert.equal(c.input.keys[10]!.pubkey, PROGRAM, 'absent referral sentinel');
    assert.equal(c.input.keys[15]!.pubkey, PROGRAM, 'CPI event program');
    assert.equal(new Set(c.input.keys.map(key => key.pubkey)).size, 15, c.name);
    assert.equal(PublicKey.isOnCurve(new PublicKey(c.parameters.owner)), false);
    assert.equal(c.input.keys[0]!.pubkey, OWNER);
    const change = c.parameters.instruction === INCREASE;
    const position = c.input.keys[4]!.pubkey;
    assert.equal(c.input.keys[5]!.pubkey, requestAddress(position, c.parameters.params.counter, change));
    assert.notEqual(c.input.keys[5]!.pubkey, requestAddress(position, c.parameters.params.counter, !change));
  }
});

// String formatting only, with no monetary calculation or rounding.
function usd6(raw: string): string {
  const digits = raw.padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return digits.slice(0, -6) + (fraction ? `.${fraction}` : '');
}

test('all nine custody/operation cases have contract-valid expectations stated from parameters', async () => {
  const { cases } = await read();
  for (const symbol of ['SOL', 'BTC', 'ETH']) {
    for (const operation of ['open', 'full_close', 'partial_close']) {
      assert.equal(cases.filter(c => c.name === `${symbol.toLowerCase()}_short_${operation}`).length, 1, `${symbol}/${operation}`);
    }
  }
  for (const c of cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    const a = c.expected;
    assert(a.kind === 'perp.open' || a.kind === 'perp.close');
    assert.equal(a.venue, 'jupiter');
    assert.equal(a.market, c.parameters.symbol);
    assert.equal(a.side, 'short');
    assert.equal(a.settle, 'keeper');
    assert.equal(a.account, c.input.keys[4]!.pubkey);
    assert.equal(a.limitPrice, usd6(c.parameters.params.priceSlippage));
    assert.equal(a.sizeBase, undefined, 'base size requires external position/price state');
    const p = c.parameters.params;
    if (a.kind === 'perp.open') {
      assert.equal(c.parameters.instruction, INCREASE);
      assert.equal(a.sizeUsd, usd6(p.sizeUsdDelta));
      assert.deepEqual(a.collateral, { asset: { mint: USDC, symbol: 'USDC', decimals: 6 }, amount: usd6(p.collateralTokenDelta!) });
    } else {
      assert.equal(c.parameters.instruction, DECREASE);
      assert.equal(p.collateralUsdDelta, '0');
      assert.equal(a.collateral, undefined, 'close proceeds depend on keeper execution');
      if (p.entirePosition) {
        assert.equal(p.sizeUsdDelta, '0');
        assert.equal(Object.hasOwn(a, 'sizeUsd'), false, 'entire-position zero is a sentinel, not zero exposure');
      } else {
        assert.equal(p.entirePosition, false);
        assert.equal(a.sizeUsd, usd6(p.sizeUsdDelta));
      }
    }
  }
  assert(cases.some(c => c.parameters.params.counter === '0'));
  assert(cases.some(c => c.parameters.params.counter === '18446744073709551615'));
  assert(cases.some(c => c.parameters.params.sizeUsdDelta === '9007199254740993'));
  assert(cases.some(c => c.parameters.params.sizeUsdDelta === '18446744073709551615'));
  assert(cases.some(c => c.parameters.params.sizeUsdDelta === '1'));
});
