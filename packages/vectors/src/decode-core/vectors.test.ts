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

test('decode-core manifest pins all six families, counts, sources and hashes', async () => {
  const receipt = await manifest();
  assert.equal(receipt.format, 'vectors-decode-v1');
  assert.equal(receipt.network, 'offline');
  const names = ['ata.json', 'compute-budget.json', 'memo.json', 'system.json', 'token-2022.json', 'token.json'];
  assert.deepEqual(Object.keys(receipt.files).sort(), names);
  assert.deepEqual((await readdir(outputDirectory)).sort(), [...names, 'manifest.json'].sort());
  assert.deepEqual(Object.keys(receipt.oracles).sort(), ['@solana/spl-memo', '@solana/spl-token', '@solana/web3.js']);
  for (const [name, sha] of Object.entries(receipt.sources)) assert.equal(sha256(await readFile(new URL(name, import.meta.url))), sha, name);
  let total = 0;
  for (const [name, file] of Object.entries(receipt.files)) {
    const bytes = await readFile(new URL(name, outputDirectory), 'utf8');
    assert.equal(sha256(bytes), file.sha256, name);
    assert.equal(encode(JSON.parse(bytes)), bytes, name);
    const cases = await vectors(name);
    assert.equal(cases.length, file.cases, name);
    assert.equal(new Set(cases.map(c => c.name)).size, cases.length, name);
    total += cases.length;
  }
  assert.equal(receipt.cases, total);
});

test('every expected action, instruction and metadata record validates against contracts', async () => {
  for (const name of Object.keys((await manifest()).files)) {
    for (const c of await vectors(name)) {
      assert(c.expected.length > 0, c.name);
      for (const monetaryField of ['lamports', 'amount', 'microLamports']) {
        if (monetaryField in c.input.params) assert.equal(typeof c.input.params[monetaryField], 'string', `${c.name}/${monetaryField}`);
      }
      assert.deepEqual(IxSchema.parse(c.input.instruction), c.input.instruction, c.name);
      for (const action of c.expected) assert.deepEqual(DecodedActionSchema.parse(action), action, c.name);
      for (const asset of Object.values(c.input.context.assets)) AssetRefSchema.parse(asset);
      for (const asset of Object.values(c.input.context.tokenAccounts)) AssetRefSchema.parse(asset);
    }
  }
});

test('stated parameters replay exact bytes, account order and signer/writable metas', async () => {
  for (const name of Object.keys((await manifest()).files)) {
    for (const c of await vectors(name)) assert.deepEqual(serializeInstruction(buildInstruction(c.input.builder, c.input.params)), c.input.instruction, `${name}/${c.name}`);
  }
});

test('exact transfer boundary oracles distinguish units, decimals and unsafe integers', async () => {
  for (const name of ['system.json', 'token.json', 'token-2022.json']) {
    const cases = await vectors(name);
    for (const suffix of ['zero', 'u64_max', 'above_safe_integer']) assert(cases.some(c => c.name === `transfer_${suffix}`));
    for (const c of cases) {
      const action = c.expected[0]!;
      if (action.kind !== 'transfer') continue;
      const raw = c.input.params.amount ?? c.input.params.lamports;
      assert.equal(typeof raw, 'string', c.name);
      const [whole, fraction = ''] = action.amount.split('.');
      assert(fraction.length <= action.asset.decimals, c.name);
      assert.equal(BigInt(`${whole}${fraction.padEnd(action.asset.decimals, '0')}`), BigInt(raw as string), c.name);
      // Check the bytes independently of the client's decoder or our decoder.
      const data = Buffer.from(c.input.instruction.dataB64, 'base64');
      const offset = name === 'system.json' ? 4 : 1;
      assert.equal(data.readBigUInt64LE(offset), BigInt(raw as string), c.name);
    }
  }
});

test('authority removal, multisig metas, takeover and token initialization are covered', async () => {
  for (const name of ['token.json', 'token-2022.json']) {
    const cases = await vectors(name);
    for (const required of ['approve', 'approve_checked', 'set_account_owner', 'set_close_authority', 'set_mint_authority', 'set_remove_mint_authority', 'set_remove_freeze_authority', 'close_account', 'initialize_account', 'initialize_account2', 'initialize_account3']) assert(cases.some(c => c.name === required), `${name}/${required}`);
    const multi = cases.find(c => c.name === 'transfer_checked_multisig')!;
    assert.deepEqual(multi.input.instruction.keys.slice(3).map(k => [k.isSigner, k.isWritable]), [[false, false], [true, false], [true, false]]);
    for (const c of cases.filter(c => c.input.params.newAuthority === null)) assert.equal('to' in c.expected[0]!, false);
  }
  const system = await vectors('system.json');
  for (const name of ['assign', 'assign_with_seed', 'allocate', 'allocate_with_seed', 'create_account', 'create_account_with_seed', 'transfer_with_seed']) assert(system.some(c => c.name === name), name);
});

test('ATA addresses support off-curve vault owners and both token programs', async () => {
  const cases = await vectors('ata.json');
  assert.equal(cases.length, 8);
  for (const c of cases) {
    assert.equal(PublicKey.isOnCurve(c.input.params.owner as string), false, c.name);
    assert.equal(c.input.instruction.keys[1]!.pubkey, c.input.params.associatedToken);
    assert.equal(c.input.instruction.keys[5]!.pubkey, c.input.params.tokenProgramId);
    assert.equal(Buffer.from(c.input.instruction.dataB64, 'base64').toString('hex'), c.name.includes('idempotent') ? '01' : '');
  }
});

test('Memo preserves UTF-8, empty strings, deployment ids and signer order', async () => {
  const cases = await vectors('memo.json');
  assert.equal(cases.length, 9);
  assert.equal(new Set(cases.map(c => c.input.instruction.programId)).size, 3);
  for (const c of cases) {
    assert.equal(c.input.instruction.programId, c.input.params.programId ?? MEMO_PROGRAM_ID.toBase58());
    assert.equal(Buffer.from(c.input.instruction.dataB64, 'base64').toString('utf8'), c.input.params.memo);
    assert.deepEqual(c.expected, [{ kind: 'memo', detail: c.input.params.memo }]);
    assert.deepEqual(c.input.instruction.keys.map(k => k.pubkey), c.input.params.multiSigners);
    assert(c.input.instruction.keys.every(k => k.isSigner && !k.isWritable));
  }
});

test('compute prices retain the full u64 including above-safe-integer values', async () => {
  const cases = await vectors('compute-budget.json');
  assert.equal(cases.length, 8);
  for (const c of cases.filter(c => c.input.params.microLamports !== undefined)) {
    assert.equal(Buffer.from(c.input.instruction.dataB64, 'base64').readBigUInt64LE(1).toString(), c.input.params.microLamports);
    assert.deepEqual(c.expected, [{ kind: 'compute.budget', detail: `Compute unit price ${c.input.params.microLamports}` }]);
  }
});

test('the legacy create-account boundary refuses rent it cannot encode losslessly', () => {
  for (const builder of ['SystemProgram.createAccount', 'SystemProgram.createAccountWithSeed']) {
    for (const lamports of ['9007199254740993', '-1']) assert.throws(() => buildInstruction(builder, { lamports }), /Unsafe create-account rent/);
  }
});
