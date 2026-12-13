import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import type { PhoenixDecodeFile, PhoenixSequenceFile } from './corpus.ts';
import { generate, outputDirectory } from './generate.ts';
import { CANONICAL_MINT, EMBER_PROGRAM, EMBER_STATE, ETERNAL_PROGRAM, USDC_ASSET, encode, oracle, oracleBytes, sha256 } from './oracle.ts';
import type { Ven07DecodeFile } from './ven07.ts';
import { decompileCompactVaultMessage } from './ven07.ts';

const readIxFile = async (): Promise<PhoenixDecodeFile> =>
  JSON.parse(await readFile(new URL('ix.json', outputDirectory), 'utf8')) as PhoenixDecodeFile;
const readSeqFile = async (): Promise<PhoenixSequenceFile> =>
  JSON.parse(await readFile(new URL('withdraw-approval.json', outputDirectory), 'utf8')) as PhoenixSequenceFile;
const readVen07File = async (): Promise<Ven07DecodeFile> =>
  JSON.parse(await readFile(new URL('ven07.json', outputDirectory), 'utf8')) as Ven07DecodeFile;

const disc = (name: string): Buffer => createHash('sha256').update(name).digest().subarray(0, 8);
const u64 = (raw: string): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(raw));
  return b;
};
const u128 = (raw: string): Buffer => {
  const v = BigInt(raw);
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & 0xffff_ffff_ffff_ffffn, 0);
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
};
const optU64 = (raw: string | null): Buffer => (raw === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(raw)]));

test('Phoenix corpus regenerates byte for byte offline', async () => {
  assert.deepEqual(await generate(true), {
    files: 4,
    cases: 56,
    sha: sha256(await readFile(new URL('manifest.json', outputDirectory))),
  });
});

