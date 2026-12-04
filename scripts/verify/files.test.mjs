import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectProof, inspectVectors, proofEntries, sha256 } from './files.mjs';
import { entry, signature, absentSignature, programId, failure, other } from './fixtures.mjs';

test('nested records preserve independent success and exact failure expectations', () => {
  const records = proofEntries({ multisig: other, cut3: { signatures: [entry(), entry({ signature: absentSignature, expectedError: failure, expectedErrorName: 'Unauthorized' })] } }, 'proof.json');
  assert.equal(records.length, 2);
  assert.equal(records[1].expectedErrorName, 'Unauthorized');
  assert.deepEqual(records[1].expectedError, failure);
  assert.equal(proofEntries({ proposal: entry({ sig: signature, signature: null }) }, 'proof.json').length, 1);
});

test('bare, malformed and unannotated signatures cannot disappear from verification', () => {
  for (const doc of [
    { signatures: [signature] }, { signatures: ['wrong'] }, [signature], { tx: signature },
    { signature: 'wrong' }, { fillSig: signature }, { executeSignature: signature },
    entry({ signer: undefined }), entry({ programId: undefined }), entry({ expectedError: undefined }),
    entry({ signer: '1'.repeat(33) }), entry({ signature: '2'.repeat(64) }),
    entry({ expectedError: true }), entry({ expectedErrorName: 'Unauthorized' }), entry({ expectedError: failure, expectedErrorName: null }),
  ]) assert.throws(() => proofEntries(doc, 'bad.json'));
  const missing = entry(); delete missing.expectedError;
  assert.throws(() => proofEntries(missing, 'bad.json'), /expectedError must be explicit/);
  assert.equal(proofEntries({ signature: null }, 'optional.json').length, 0);
});

test('proof traversal validates all JSON and inventories gate files without claiming their result passed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-proof-'));
  await mkdir(join(root, 'gates'));
  await writeFile(join(root, 'gates/local.json'), JSON.stringify({ pass: false, reason: 'close path unavailable' }));
  await writeFile(join(root, 'transactions.json'), JSON.stringify({ signatures: [entry()] }));
  const result = await inspectProof(root);
  assert.equal(result.gates, 1);
  assert.equal(result.entries.length, 1);
  assert.equal(result.files.length, 2);
  await writeFile(join(root, 'gates/local.json'), '{}');
  await assert.rejects(() => inspectProof(root), /empty gate/);
  await writeFile(join(root, 'gates/local.json'), '{');
  await assert.rejects(() => inspectProof(root), SyntaxError);
});

test('proof symlinks are rejected rather than silently excluding or following evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-link-'));
  await symlink('/tmp', join(root, 'linked'));
  await assert.rejects(() => inspectProof(root), /symbolic link/);
});

test('vector manifests detect corrupted bytes, count drift and path traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-vectors-'));
  const content = JSON.stringify({ cases: [{ name: 'approval', programId }] });
  const manifest = { files: { 'ix.json': { sha256: sha256(content), cases: 1 } } };
  await writeFile(join(root, 'ix.json'), content);
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  assert.equal((await inspectVectors(root)).cases, 1);
  await writeFile(join(root, 'ix.json'), `${content}\n`);
  await assert.rejects(() => inspectVectors(root), /hash mismatch/);
  await writeFile(join(root, 'ix.json'), content);
  manifest.files['ix.json'].cases = 2;
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(() => inspectVectors(root), /count mismatch/);
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ files: { '../escape.json': { sha256: 'a' } } }));
  await assert.rejects(() => inspectVectors(root), /escapes/);
});
