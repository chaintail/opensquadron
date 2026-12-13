import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { MEMO_PROGRAM_ID } from '@solana/spl-memo';
import { AssetRefSchema, DecodedActionSchema, IxSchema } from '@opensquadron/contracts';
import { buildInstruction, serializeInstruction } from './builders.ts';
import type { Vector } from './builders.ts';
import { generate, outputDirectory, encode, sha256 } from './generate.ts';

type Manifest = {
  format: string; network: string; cases: number;
  oracles: Record<string, string>; sources: Record<string, string>;
  files: Record<string, { cases: number; sha256: string }>;
};
async function manifest(): Promise<Manifest> {
  return JSON.parse(await readFile(new URL('manifest.json', outputDirectory), 'utf8')) as Manifest;
}
async function vectors(name: string): Promise<Vector[]> {
  const document = JSON.parse(await readFile(new URL(name, outputDirectory), 'utf8')) as { cases: Vector[] };
  return document.cases;
}

test('decode-core corpus reproduces byte for byte offline from official clients', async () => {
  const result = await generate(true);
  assert.equal(result.files, 7);
  assert(result.cases >= 90);
});

