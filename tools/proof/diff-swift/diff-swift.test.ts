import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTypeScriptDiff } from '../diff/ts-runner.ts';
import {
  CHAINCORE_CORPUS_DATA_REL,
  CHAINCORE_DIFF_TEST_REL,
  CORPUS_REL,
  SWIFT_TEST_REL,
  TS_HASHES_REL,
  compareSwiftDigest,
  generateEmbeddedCorpusSwift,
  parseSwiftGateDigest,
  verifyEmbeddedCorpusSwift,
} from './swift-runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

test('DifferentialCorpusData.swift matches committed 550-case corpus and TS hash manifest byte-for-byte', async () => {
  const corpusBytes = await readFile(join(REPO_ROOT, CORPUS_REL));
  const tsHashesBytes = await readFile(join(REPO_ROOT, TS_HASHES_REL));
  const swiftSource = await readFile(join(REPO_ROOT, CHAINCORE_CORPUS_DATA_REL), 'utf8');

  verifyEmbeddedCorpusSwift(swiftSource, corpusBytes, tsHashesBytes);
  assert.equal(swiftSource, generateEmbeddedCorpusSwift(corpusBytes, tsHashesBytes));

  // Mutating the embedded SHA-256 must be rejected.
  const mutated = swiftSource.replace(
    /generatedExpectedSha256: String = "[0-9a-f]{64}"/,
    `generatedExpectedSha256: String = "${'0'.repeat(64)}"`,
  );
  assert.throws(() => verifyEmbeddedCorpusSwift(mutated, corpusBytes, tsHashesBytes), /generatedExpectedSha256 mismatch/);
});

test('ChainCoreDecodeTests DifferentialDecodeTests.swift is byte-identical to tools/proof/diff-swift/swift copy', async () => {
  const canonical = await readFile(join(REPO_ROOT, SWIFT_TEST_REL), 'utf8');
  const synced = await readFile(join(REPO_ROOT, CHAINCORE_DIFF_TEST_REL), 'utf8');
  assert.equal(synced, canonical);
});

test('parseSwiftGateDigest and compareSwiftDigest round-trip and catch hash or count mutations', async () => {
  const tsRun = await runTypeScriptDiff(REPO_ROOT);
  const m = tsRun.manifest;
  const line = [
    `QA02B-SWIFT-DIFF cases=${m.totalCases}`,
    `overallSha256=${m.overallSha256}`,
    `decodeCore=${m.sections.decodeCore.sha256}`,
    `decodeJupiter=${m.sections.decodeJupiter.sha256}`,
    `decodePercolator=${m.sections.decodePercolator.sha256}`,
    `decodePhoenix=${m.sections.decodePhoenix.sha256}`,
    `squadsMessages=${m.sections.squadsMessages.sha256}`,
    `generatedMessages=${m.sections.generatedMessages.sha256}`,
    'mismatches=0',
  ].join(' ');

  const parsed = parseSwiftGateDigest(`swift test noise\n${line}\ntrailing`);
  assert.ok(parsed);
  assert.equal(compareSwiftDigest(m, parsed).equal, true);

  const badHash = parseSwiftGateDigest(line.replace(m.sections.generatedMessages.sha256, '0'.repeat(64)));
  assert.ok(badHash);
  assert.equal(compareSwiftDigest(m, badHash).equal, false);

  const nonZeroMismatches = parseSwiftGateDigest(line.replace('mismatches=0', 'mismatches=1'));
  assert.ok(nonZeroMismatches);
  assert.equal(compareSwiftDigest(m, nonZeroMismatches).equal, false);
});

test('committed proof/diff/ios.json matches TypeScript 783-case oracle with zero differential mismatches', async () => {
  const reportPath = join(REPO_ROOT, 'proof/diff/ios.json');
  assert.ok(existsSync(reportPath), 'proof/diff/ios.json must be committed');
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  const tsRun = await runTypeScriptDiff(REPO_ROOT);

  assert.equal(report.format, 'opensquadron-diff-report-v1');
  assert.equal(report.task, 'DEC-MIRROR');
  assert.equal(report.status, 'PASS');
  assert.equal(report.typescript.totalCases, 783);
  assert.equal(report.typescript.overallSha256, tsRun.manifest.overallSha256);
  assert.equal(report.typescript.sections.decodePercolator.count, 52);
  assert.equal(report.typescript.sections.decodePhoenix.count, 64);
  assert.match(report.swift.iosGateLine, /^IOS-GATE PASS chaincore=\d+\/\d+ /);
  assert.equal(report.swift.iosGatePassed, true);
  assert.equal(report.swift.generatedMessages550AndFullHashParity.status, 'PASS');
  assert.equal(report.swift.generatedMessages550AndFullHashParity.cases, 783);
  assert.equal(report.swift.generatedMessages550AndFullHashParity.differences, 0);
  assert.equal(report.swift.generatedMessages550AndFullHashParity.comparison.equal, true);
  assert.equal(
    report.swift.generatedMessages550AndFullHashParity.comparison.parsed.overallSha256,
    tsRun.manifest.overallSha256,
  );
  assert.equal(
    report.swift.generatedMessages550AndFullHashParity.comparison.parsed.decodePercolator,
    tsRun.manifest.sections.decodePercolator.sha256,
  );
  assert.equal(
    report.swift.generatedMessages550AndFullHashParity.comparison.parsed.decodePhoenix,
    tsRun.manifest.sections.decodePhoenix.sha256,
  );
  assert.deepEqual(report.openDifferences, []);
});
