import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import type { Ix } from '@opensquadron/contracts';
import type { DecodeFile } from './corpus.ts';
import type { Ven04DecodeFile } from './ven04.ts';
import { generate, outputDirectory } from './generate.ts';
import { BTC, DEX, ETH, OWNER, PROGRAM, VAULT, encode, instruction, provenance, sha256 } from './oracle.ts';
import type { Parameters } from './oracle.ts';

const read = async (): Promise<DecodeFile> => JSON.parse(await readFile(new URL('ix.json', outputDirectory), 'utf8')) as DecodeFile;
const readVen04 = async (): Promise<Ven04DecodeFile> => JSON.parse(await readFile(new URL('ven04.json', outputDirectory), 'utf8')) as Ven04DecodeFile;
// Independent wire instrument: no vendored writer or production decoder is used.
function u64(raw: string): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(raw)); return b; }
function wire(p: Parameters): Buffer {
  switch (p.op) {
    case 5: case 19: return Buffer.from([p.op]);
    case 6: case 7: return Buffer.concat([Buffer.from([p.op]), u64(p.amount)]);
    case 10: return Buffer.from([10, p.flag]);
    case 11: return Buffer.concat([Buffer.from([11, p.mode]), u64(p.qty), u64(p.execPrice ?? '0')]);
    case 23: return Buffer.concat([Buffer.from([23, p.legs.length]), ...p.legs.map(l =>
      Buffer.concat([Buffer.from([l.mode, l.takerIsLong ? 1 : 0]), u64(l.maxQty), u64(l.limitPrice ?? '0')]))]);
  }
}
const meta = (pubkey: string, isSigner = false, isWritable = true): Ix['keys'][number] => ({ pubkey, isSigner, isWritable });
function metas(p: Parameters): Ix['keys'] {
  switch (p.op) {
    case 5: return [meta(p.dex), meta(p.portfolio), meta(p.owner, true, false)];
    case 6: case 7: return [meta(p.dex), meta(p.portfolio), meta(p.authority, true, false), meta(p.tokenAccount),
      meta(p.mint, false, false), meta(p.vault), meta('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', false, false)];
    case 10: return [meta(p.dex), meta(p.market), meta(p.portfolio), ...(p.flag === 1 ? [meta(p.owner!, true, false)] : [])];
    case 11: return [meta(p.dex), meta(p.market), meta(p.longPortfolio), meta(p.longOwner, true, false), meta(p.shortPortfolio), meta(p.shortOwner, true, false)];
    case 19: return [meta(p.account), meta(p.authority, true, false), meta(p.destination)];
    case 23: return [meta(p.dex), meta(p.takerPortfolio), meta(p.taker, true, false), meta(p.lpPortfolio), meta(p.matcherProgram, false, false), meta(p.matcherCtx),
      ...p.legs.map(l => meta(l.market)), ...(p.extraAccounts ?? []).map(a => meta(a, false, false))];
  }
}
function units(raw: string): string {
  const digits = raw.padStart(7, '0'), fraction = digits.slice(-6).replace(/0+$/, '');
  return digits.slice(0, -6) + (fraction ? `.${fraction}` : '');
}

test('Percolator pinned CLI and ven04 corpora regenerate byte for byte without network access', async () => {
  const result = await generate(true);
  assert.deepEqual(result, { files: 3, cases: 48, sha: sha256(await readFile(new URL('manifest.json', outputDirectory))) });
});

test('Percolator manifest pins oracle source, license, canonical outputs and seven operations', async () => {
  const bytes = await readFile(new URL('manifest.json', outputDirectory));
  const manifest = JSON.parse(bytes.toString());
  assert.equal(encode(manifest), bytes.toString());
  assert.equal(manifest.network, 'offline');
  assert.equal(manifest.programId, PROGRAM);
  assert.deepEqual(manifest.oracle, provenance());
  assert.equal(manifest.oracle.commit, 'dc6bdde6e36c1ac68134527104a52446e7625eac');
  assert.equal(manifest.oracle.license, 'Apache-2.0');
  assert.deepEqual(manifest.coverage.ops, [5, 6, 7, 10, 11, 19, 23]);
  const corpus = await readFile(new URL('ix.json', outputDirectory));
  const document = await read();
  const ven04Bytes = await readFile(new URL('ven04.json', outputDirectory));
  const ven04Doc = await readVen04();
  assert.equal(encode(document), corpus.toString());
  assert.equal(encode(ven04Doc), ven04Bytes.toString());
  assert.equal(document.format, 'vectors-decode-v1');
  assert.equal(ven04Doc.format, 'vectors-decode-v1');
  assert.equal(manifest.format, document.format);
  assert.equal(document.programId, PROGRAM);
  assert.equal(ven04Doc.programId, PROGRAM);
  assert.equal(manifest.coverage.cases, document.cases.length + ven04Doc.cases.length);
  assert.deepEqual(manifest.files, {
    'ix.json': { sha256: sha256(corpus), bytes: corpus.length, cases: document.cases.length },
    'ven04.json': { sha256: sha256(ven04Bytes), bytes: ven04Bytes.length, cases: ven04Doc.cases.length },
  });
  assert.deepEqual([...new Set(document.cases.map(c => c.parameters.op))].sort((a, b) => a - b), manifest.coverage.ops);
  assert.equal(new Set(document.cases.map(c => c.name)).size, document.cases.length);
  assert.equal(new Set(ven04Doc.cases.map(c => c.name)).size, ven04Doc.cases.length);
  assert.equal(document.cases.length, 33);
  assert.equal(ven04Doc.storedMessages.length, 4);
  assert.equal(ven04Doc.cases.length, 15);
  assert.equal(PublicKey.isOnCurve(new PublicKey(OWNER)), false);
  assert.equal(PublicKey.findProgramAddressSync([Buffer.from('dvlt'), new PublicKey(DEX).toBuffer()], new PublicKey(PROGRAM))[0].toBase58(), VAULT);
});

test('Percolator independent wire layout and ordered signer/writable metas agree with every CLI instruction', async () => {
  for (const c of (await read()).cases) {
    const replay = instruction(c.parameters);
    assert.equal(c.parameters.builder, replay.builder, c.name);
    assert.deepEqual(c.input, replay.ix, c.name);
    assert.equal(c.input.programId, PROGRAM, c.name);
    assert.deepEqual(Buffer.from(c.input.dataB64, 'base64'), wire(c.parameters), c.name);
    assert.deepEqual(c.input.keys, metas(c.parameters), c.name);
    const signerCount = c.parameters.op === 10 ? (c.parameters.flag === 1 ? 1 : 0) : c.parameters.op === 11 ? 2 : 1;
    assert.equal(c.input.keys.filter(k => k.isSigner).length, signerCount, c.name);
  }
});

test('Percolator contract expectations preserve exact amounts, trade sides, counterparty legs and refusal reasons', async () => {
  for (const c of (await read()).cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    for (const f of c.expectedFlags) RiskFlagSchema.parse(f);
    const p = c.parameters, a = c.expected;
    if (a.kind === 'unknown') {
      assert.deepEqual(a, { kind: 'unknown', programId: PROGRAM, accounts: c.input.keys, dataHex: wire(p).toString('hex') }, c.name);
      assert(c.expectedFlags.length === 1 && c.expectedFlags[0]!.code === 'UNKNOWN_PROGRAM', c.name);
      assert(
        p.op === 10 ||
        (p.op === 11 && (p.execPrice === undefined || c.name === 'bilateral_vault_both_legs' ||
          c.name === 'bilateral_vault_neither_leg' || c.name === 'bilateral_squadron_counterparty' ||
          c.name === 'bilateral_owner_unverified')) ||
        (p.op === 19 && p.destination !== p.authority) ||
        (p.op === 23 && (p.legs.length !== 1 || p.legs[0]!.mode === 4 || p.legs[0]!.limitPrice === undefined)),
        c.name,
      );
    } else if (p.op === 5 || p.op === 19) {
      assert.equal(a.kind, 'perp.account', c.name);
      assert(a.kind === 'perp.account');
      assert.equal(a.account, p.op === 5 ? p.portfolio : p.account, c.name);
      assert.equal(a.op, p.op === 5 ? 'create' : 'close', c.name);
      if (p.op === 19) {
        assert.equal(a.rentRecipient, p.destination, c.name);
        assert.equal(p.destination, p.authority, c.name);
      }
      assert.deepEqual(c.expectedFlags, [], c.name);
    } else if (p.op === 6 || p.op === 7) {
      assert(a.kind === 'perp.collateral');
      assert.equal(a.direction, p.op === 6 ? 'deposit' : 'withdraw', c.name);
      assert.equal(a.amount, units(p.amount), c.name);
      assert.equal(a.asset.mint, p.mint, c.name);
      assert.equal(a.asset.decimals, 6, c.name);
      assert.equal(a.account, p.portfolio, c.name);
      assert.deepEqual(c.expectedFlags, [], c.name);
    } else {
      assert(a.kind === 'perp.open' || a.kind === 'perp.close');
      assert(p.op === 11 || p.op === 23);
      const leg = p.op === 23 ? p.legs[0]! : null;
      assert.equal(a.kind, (leg?.mode ?? (p.op === 11 ? p.mode : -1)) === 0 ? 'perp.open' : 'perp.close', c.name);
      if (p.op === 11) {
        const vaultIsLong = c.context.vault === p.longOwner;
        assert.equal(a.side, vaultIsLong ? 'long' : 'short', c.name);
        assert.equal(a.account, vaultIsLong ? p.longPortfolio : p.shortPortfolio, c.name);
        assert.deepEqual(a.counterparty, {
          account: vaultIsLong ? p.shortPortfolio : p.longPortfolio,
          side: vaultIsLong ? 'short' : 'long',
        }, c.name);
      } else {
        assert.equal(a.side, leg!.takerIsLong ? 'long' : 'short', c.name);
        assert.equal(a.account, p.takerPortfolio, c.name);
        assert.equal(a.counterparty, undefined, c.name);
      }
      assert.equal(a.market, (leg?.market ?? (p.op === 11 ? p.market : '')) === BTC ? 'BTC' : 'ETH', c.name);
      assert.equal(a.sizeBase, units(p.op === 11 ? p.qty : leg!.maxQty), c.name);
      assert.equal(a.limitPrice, units(p.op === 11 ? p.execPrice! : leg!.limitPrice!), c.name);
      assert.equal(a.settle, 'sync', c.name);
      assert.equal(a.sizeUsd, undefined, 'no external price or exposure state');
      assert.equal(a.collateral, undefined, 'trade instruction does not move collateral');
      assert.deepEqual(c.expectedFlags, [], c.name);
    }
    if (a.kind !== 'unknown') { assert('venue' in a); assert.equal(a.venue, 'percolator'); }
  }
});

test('Percolator coverage includes precision boundaries, optional authorities, limits and basket tails', async () => {
  const cases = (await read()).cases, params = cases.map(c => c.parameters);
  for (const op of [6, 7]) {
    for (const amount of ['1', '3000000', '9007199254740993', '18446744073709551615']) {
      assert(params.some(p => p.op === op && (p.op === 6 || p.op === 7) && p.amount === amount), `${op}/${amount}`);
    }
  }
  for (const flag of [0, 1, 2]) assert(params.some(p => p.op === 10 && p.flag === flag));
  for (const mode of [0, 1, 4]) for (const side of [false, true]) {
    assert(params.some(p => p.op === 23 && p.legs.length === 1 && p.legs[0]!.mode === mode && p.legs[0]!.takerIsLong === side));
  }
  assert(params.some(p => p.op === 23 && p.legs.length === 2 && p.legs[1]!.market === ETH));
  assert(params.some(p => p.op === 23 && p.extraAccounts?.length === 2));
  assert(params.some(p => p.op === 23 && p.extraAccounts === undefined));
  assert(params.some(p => p.op === 19 && p.destination !== p.authority));
  assert(params.some(p => p.op === 11 && p.execPrice === undefined));
  const names = new Set(cases.map(c => c.name));
  for (const required of [
    'bilateral_open_short_vault',
    'bilateral_vault_both_legs',
    'bilateral_vault_neither_leg',
    'bilateral_squadron_counterparty',
    'bilateral_owner_unverified',
  ]) assert(names.has(required), required);
});
