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

// String formatting only, with no monetary calculation or rounding.
function usd6(raw: string): string {
  const digits = raw.padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return digits.slice(0, -6) + (fraction ? `.${fraction}` : '');
}

