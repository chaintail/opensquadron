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

