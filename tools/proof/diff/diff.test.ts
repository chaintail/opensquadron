import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DecodedActionSchema, RiskFlagSchema } from '@opensquadron/contracts';
import { runTypeScriptDiff } from './ts-runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

test('TypeScript differential run covers all 223 decode vectors/messages, 10 Squads messages and 550 generated messages', async () => {
  const result = await runTypeScriptDiff(REPO_ROOT);
  assert.equal(result.vectorExpectationChecks.decodeCoreMatched, 95);
  assert.equal(result.vectorExpectationChecks.decodeJupiterMatched, 12);
  assert.equal(result.vectorExpectationChecks.decodePercolatorMatched, 33);
  assert.equal(result.vectorExpectationChecks.decodePercolatorVen04Matched, 15);
  assert.equal(result.vectorExpectationChecks.decodePercolatorMessagesMatched, 4);
  assert.equal(result.vectorExpectationChecks.decodePhoenixSingleMatched, 40);
  assert.equal(result.vectorExpectationChecks.decodePhoenixSequenceMatched, 6);
  assert.equal(result.vectorExpectationChecks.decodePhoenixVen07Matched, 10);
  assert.equal(result.vectorExpectationChecks.decodePhoenixVen07MessagesMatched, 8);
  assert.equal(result.vectorExpectationChecks.squadsMessagesMatched, 10);
  assert.equal(result.manifest.sections.decodePercolator.count, 52);
  assert.equal(result.manifest.sections.decodePhoenix.count, 64);
  assert.equal(result.manifest.sections.generatedMessages.count, 550);
  assert.equal(result.manifest.totalCases, 783);

  for (const rec of result.records) {
    for (const action of rec.actions) DecodedActionSchema.parse(action);
    for (const flag of rec.flags) RiskFlagSchema.parse(flag);
    assert.equal(rec.descriptions.length, rec.actions.length);
  }

  const committedManifest = JSON.parse(await readFile(join(HERE, 'corpus/ts-hashes.json'), 'utf8'));
  assert.deepEqual(committedManifest, result.manifest);
});

