import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createSetAuthorityInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { DecodedActionSchema, RiskFlagSchema } from '@opensquadron/contracts';
import { createDecoderRegistry, decodeInstruction, decompileStoredMessage, parseStoredMessage } from '@opensquadron/decode';
import { JUPITER_PROGRAM_ID, decode as decodeJupiter } from '@opensquadron/venue-jupiter';
import { canonicalJson, diffJson, sha256Hex } from './canonical.ts';
import { generateCorpus } from './generator.ts';
import { buildJupiterOpenIx } from './jupiter-builder.ts';
import { labeledPublicKey, offCurvePublicKey } from './prng.ts';
import {
  compareFullOutputs,
  compareHashManifests,
  parseKotlinGateDigest,
  runTypeScriptDiff,
} from './ts-runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

test('canonical JSON sorts keys deterministically and escapes control characters consistently', () => {
  const a = { z: 1, a: 'hello\n\t"\\\u0000\u001f•東京🚀', m: [true, false, null, { b: 2, a: 1 }] };
  const b = { m: [true, false, null, { a: 1, b: 2 }], a: 'hello\n\t"\\\u0000\u001f•東京🚀', z: 1 };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(
    canonicalJson({ text: '\u0000\b\f\n\r\t\u001f"\\' }),
    '{"text":"\\u0000\\b\\f\\n\\r\\t\\u001f\\"\\\\"}',
  );
  assert.equal(sha256Hex(canonicalJson(a)), sha256Hex(canonicalJson(b)));
});

test('500-message generator is byte-deterministic and matches committed corpus', async () => {
  const first = await generateCorpus();
  const second = await generateCorpus();
  assert.equal(first.count, 500);
  assert.equal(first.cases.length, 500);
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  const committed = JSON.parse(await readFile(join(HERE, 'corpus/generated-500.json'), 'utf8'));
  assert.deepEqual(committed, first);

  const borshCount = first.cases.filter(c => c.encoding === 'borsh').length;
  const compactCount = first.cases.filter(c => c.encoding === 'compact').length;
  assert.equal(borshCount, 250);
  assert.equal(compactCount, 250);

  let oneLut = 0;
  let twoLut = 0;
  let loadedProgramIds = 0;
  for (const c of first.cases) {
    const parsed = parseStoredMessage(new Uint8Array(Buffer.from(c.messageHex, 'hex')), c.encoding);
    if (parsed.addressTableLookups.length === 1) oneLut++;
    if (parsed.addressTableLookups.length === 2) twoLut++;
    if (parsed.instructions.some(ix => ix.programIdIndex >= parsed.accountKeys.length)) loadedProgramIds++;
  }
  assert.ok(oneLut >= 10, `expected >= 10 single-LUT messages, got ${oneLut}`);
  assert.ok(twoLut >= 5, `expected >= 5 dual-LUT messages, got ${twoLut}`);
  assert.ok(loadedProgramIds >= 15, `expected >= 15 lookup-loaded program ID messages, got ${loadedProgramIds}`);
});

test('TypeScript differential run covers all 107 decode vectors, 10 Squads messages and 500 generated messages', async () => {
  const result = await runTypeScriptDiff(REPO_ROOT);
  assert.equal(result.vectorExpectationChecks.decodeCoreMatched, 95);
  assert.equal(result.vectorExpectationChecks.decodeJupiterMatched, 12);
  assert.equal(result.vectorExpectationChecks.squadsMessagesMatched, 10);
  assert.equal(result.manifest.sections.generatedMessages.count, 500);
  assert.equal(result.manifest.totalCases, 617);

  for (const rec of result.records) {
    for (const action of rec.actions) DecodedActionSchema.parse(action);
    for (const flag of rec.flags) RiskFlagSchema.parse(flag);
    assert.equal(rec.descriptions.length, rec.actions.length);
  }

  const committedManifest = JSON.parse(await readFile(join(HERE, 'corpus/ts-hashes.json'), 'utf8'));
  assert.deepEqual(committedManifest, result.manifest);
});

test('comparator catches single-field, flag, wording and hash mutations', async () => {
  const result = await runTypeScriptDiff(REPO_ROOT);
  assert.equal(compareHashManifests(result.manifest, result.manifest).equal, true);
  assert.equal(compareFullOutputs(result.records, result.records).equal, true);

  // Mutate one case hash in a cloned manifest
  const mutatedManifest = structuredClone(result.manifest);
  mutatedManifest.sections.generatedMessages.caseHashes['msg-001'] = '0'.repeat(64);
  mutatedManifest.sections.generatedMessages.sha256 = '0'.repeat(64);
  mutatedManifest.overallSha256 = '0'.repeat(64);
  const hashCmp = compareHashManifests(result.manifest, mutatedManifest);
  assert.equal(hashCmp.equal, false);
  assert.equal(hashCmp.caseMismatches.length, 1);
  assert.equal(hashCmp.caseMismatches[0]!.id, 'msg-001');

  // Mutate one field inside full records
  const mutatedRecords = structuredClone(result.records);
  const target = mutatedRecords.find(r => r.id === 'msg-001')!;
  target.descriptions[0]!.title += ' (altered)';
  const fullCmp = compareFullOutputs(result.records, mutatedRecords);
  assert.equal(fullCmp.equal, false);
  assert.equal(fullCmp.differences.length, 1);
  assert.equal(fullCmp.differences[0]!.id, 'msg-001');
  assert.equal(fullCmp.differences[0]!.diffs[0]!.path, '$.descriptions[0].title');

  // Gate digest parser round-trip
  const line = [
    `QA02-KOTLIN-DIFF cases=${result.manifest.totalCases}`,
    `overallSha256=${result.manifest.overallSha256}`,
    `decodeCore=${result.manifest.sections.decodeCore.sha256}`,
    `decodeJupiter=${result.manifest.sections.decodeJupiter.sha256}`,
    `squadsMessages=${result.manifest.sections.squadsMessages.sha256}`,
    `generatedMessages=${result.manifest.sections.generatedMessages.sha256}`,
    'mismatches=0',
  ].join(' ');
  const parsed = parseKotlinGateDigest(`noise\n${line}\nmore`);
  assert.ok(parsed);
  assert.equal(parsed.overallSha256, result.manifest.overallSha256);
  assert.equal(parsed.cases, 617);
  assert.equal(parsed.mismatches, 0);
  assert.deepEqual(diffJson({ a: 1 }, { a: 1 }), []);
});

test('static audit probes confirm the documented TS-side edge-case behaviors for change requests', () => {
  const vault = offCurvePublicKey('audit-vault');
  const dst = labeledPublicKey('audit-dst');

  // DIV-01: TS System and ComputeBudget decoders currently accept trailing bytes (Kotlin Cursor.end() rejects them).
  const transfer = SystemProgram.transfer({ fromPubkey: vault, toPubkey: dst, lamports: 1n });
  const sysTrailing = decodeInstruction({
    programId: transfer.programId.toBase58(),
    keys: transfer.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: Buffer.concat([transfer.data, Buffer.from([0xaa])]).toString('base64'),
  });
  assert.equal(sysTrailing.actions[0]!.kind, 'transfer');

  const cb = ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 });
  const cbTrailing = decodeInstruction({
    programId: cb.programId.toBase58(),
    keys: [],
    dataB64: Buffer.concat([cb.data, Buffer.from([0xbb])]).toString('base64'),
  });
  assert.equal(cbTrailing.actions[0]!.kind, 'compute.budget');

  // DIV-02: TS Token SetAuthority accepts authorityType = 255 (Kotlin Builtins.kt restricts 0..3).
  const setAuth = createSetAuthorityInstruction(vault, vault, 2, dst, [], TOKEN_PROGRAM_ID);
  const patchedData = Buffer.from(setAuth.data);
  patchedData[1] = 255;
  const authRes = decodeInstruction({
    programId: setAuth.programId.toBase58(),
    keys: setAuth.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: patchedData.toString('base64'),
  });
  assert.equal(authRes.actions[0]!.kind, 'token.authority');

  // DIV-03: TS Jupiter decode accepts a substituted mint on long requests if ATAs match that mint
  // (Kotlin JupiterRequests.kt line 53 checks mint == mints[market]).
  const validLong = buildJupiterOpenIx({
    owner: vault, market: 'SOL', side: 'long',
    sizeUsdDelta: 10_000_000n, collateralTokenDelta: 1_000_000_000n, priceSlippage: 130_000_000n, counter: 1n,
  });
  const usdcMint = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  const requestPda = validLong.keys[5]!.pubkey;
  const substitutedKeys = validLong.keys.map((k, i) => {
    if (i === 1) return { ...k, pubkey: getAssociatedTokenAddressSync(usdcMint, vault, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID) };
    if (i === 6) return { ...k, pubkey: getAssociatedTokenAddressSync(usdcMint, requestPda, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID) };
    if (i === 9) return { ...k, pubkey: usdcMint };
    return k;
  });
  const jupReg = createDecoderRegistry().register(JUPITER_PROGRAM_ID, ix => {
    const a = decodeJupiter(ix);
    return a ? { actions: [a], flags: [] } : null;
  });
  const subLongRes = jupReg.decode({
    programId: validLong.programId.toBase58(),
    keys: substitutedKeys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: validLong.data.toString('base64'),
  });
  // Closed on main by FIX-QA03A LOW-1: a long whose mint is not the market custody mint no longer decodes.
  assert.equal(subLongRes.actions[0]!.kind, 'unknown');

  // DIV-05: TS decompileStoredMessage accepts duplicate static accountKeys (Kotlin StoredMessages.kt rejects them).
  const dupMsg = {
    numSigners: 1,
    numWritableSigners: 1,
    numWritableNonSigners: 0,
    accountKeys: [vault, vault],
    instructions: [],
    addressTableLookups: [],
  };
  assert.deepEqual(decompileStoredMessage(dupMsg), []);

  // DIV-06: TS System Nonce emits NONCE_USE flag (Kotlin Builtins.kt returns unsupportedOrMalformedInstruction without NONCE_USE).
  const nonce = SystemProgram.nonceAdvance({ noncePubkey: dst, authorizedPubkey: vault });
  const nonceRes = decodeInstruction({
    programId: nonce.programId.toBase58(),
    keys: nonce.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: nonce.data.toString('base64'),
  });
  assert.ok(nonceRes.flags.some(f => f.code === 'NONCE_USE'));
});
