import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { PreparedTxSchema } from '@opensquadron/contracts';
import type { AccountInfo, CreateSquadronArgs, Rpc, SignIntent } from '@opensquadron/contracts';
import { verifyPrepared } from '@opensquadron/txcheck';
import { SQUADS } from '@opensquadron/testkit';
import { createSquadsCreateBuilders, SQUADRON_CREATE_DEFAULTS } from '@opensquadron/squads';
import { prepareCreation } from './prepare.ts';
import { fixture } from './support/chain.ts';

const decode = (txB64: string) => VersionedTransaction.deserialize(Buffer.from(txB64, 'base64'));
const signed = (tx: VersionedTransaction, index: number) => verify(null, tx.message.serialize(), createPublicKey({
  format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'),
    tx.message.staticAccountKeys[index]!.toBuffer()]),
}), tx.signatures[index]!);

test('unsigned creation stage equals the complete tx.json create vector byte for byte', async () => {
  const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve('@opensquadron/vectors/out/squads/tx.json')), 'utf8')) as {
    cases: { name: string; input: { creator: string; createKey: string; treasury: string; blockhash: string;
      threshold: number; timeLock: number; rentCollector: string | null;
      members: { key: string; permissions: { mask: number } }[] };
      expected: { wireHex: string; messageHex: string; byteLength: number; requiredSigners: string[] } }[];
  };
  const vector = vectors.cases.find(v => v.name === 'create_v0_with_create_key');
  assert.ok(vector);
  const a = vector.input;
  const f = fixture();
  const config = Buffer.from(f.account(SQUADS.programConfig.toBase58())!.dataB64, 'base64');
  new PublicKey(a.treasury).toBuffer().copy(config, 48);
  f.rpc.readVerified = async addresses => ({ accounts: addresses.map((address, i) => ({ address,
    owner: i === 0 ? squads.PROGRAM_ID.toBase58() : PublicKey.default.toBase58(), executable: false,
    lamports: '5000000000', slot: 100, dataB64: i === 0 ? config.toString('base64') : '' })),
    read: { match: true, endpoints: ['local:first', 'local:second'], accounts: [] } });
  f.rpc.getLatestBlockhash = async () => ({ blockhash: a.blockhash, lastValidBlockHeight: 500, slot: 100 });
  const tx = await prepareCreation(f.rpc, { creator: a.creator, threshold: a.threshold,
    timeLockSec: a.timeLock, rentCollector: a.rentCollector,
    members: a.members.map(m => ({ key: m.key, initiate: !!(m.permissions.mask & 1), vote: !!(m.permissions.mask & 2),
      execute: !!(m.permissions.mask & 4), kind: 'human' })) }, new PublicKey(a.createKey));
  PreparedTxSchema.parse(tx);
  assert.equal(Buffer.from(tx.txB64, 'base64').toString('hex'), vector.expected.wireHex);
  assert.equal(Buffer.from(decode(tx.txB64).message.serialize()).toString('hex'), vector.expected.messageHex);
  assert.equal(Buffer.from(tx.txB64, 'base64').length, vector.expected.byteLength);
  assert.deepEqual(tx.requiredSigners, vector.expected.requiredSigners);
  assert.equal(tx.computeUnitLimit, 0);
  assert.equal(tx.lastValidBlockHeight, 500);
});

test('wallet completes creation with the existing create signature; local chain stores safe defaults and exact fees', async t => {
  for (const fee of [0n, 12_345n, 9_007_199_254_740_993n]) await t.test(`fee ${fee} lamports`, async () => {
    const f = fixture();
    const treasury = f.setFee(fee);
    if (fee > 0n) f.svm.airdrop(f.wallet.publicKey, fee);
    const treasuryBefore = f.svm.getAccount(treasury)!.lamports;
    const voter = Keypair.generate().publicKey.toBase58(), agent = Keypair.generate().publicKey.toBase58();
    f.args.threshold = 2;
    f.args.members.push({ key: voter, initiate: false, vote: true, execute: true, kind: 'human' },
      { key: agent, initiate: true, vote: false, execute: false, kind: 'agent' });
    const prepared = await f.builders.createSquadron(f.args);
    PreparedTxSchema.parse(prepared);
    const tx = decode(prepared.txB64);
    const createKey = tx.message.staticAccountKeys[1]!;
    assert.deepEqual(prepared.requiredSigners, [f.args.creator, createKey.toBase58()]);
    assert.equal(prepared.purpose, 'squadron.create');
    assert.deepEqual(prepared.squadsInstructions, ['multisig_create_v2']);
    assert.deepEqual(prepared.preludePrograms, []);
    assert.equal(prepared.transactionIndex, undefined);
    assert.equal(tx.message.version, 0);
    assert.equal(tx.message.compiledInstructions.length, 1);
    assert.equal(prepared.multisig, squads.getMultisigPda({ createKey })[0].toBase58());
    assert.equal(prepared.feePayer, f.args.creator);
    assert.equal(tx.message.staticAccountKeys[0]!.toBase58(), f.args.creator);
    assert.ok(tx.signatures[0]!.every(b => b === 0));
    assert.ok(signed(tx, 1));
    assert.equal(f.svm.getAccount(new PublicKey(prepared.multisig)), null, 'building never submits');
    const partial = Buffer.from(tx.signatures[1]!);
    tx.sign([f.wallet]);
    assert.deepEqual(Buffer.from(tx.signatures[1]!), partial, 'wallet preserves partial signature');
    assert.ok(signed(tx, 0));
    assert.ok(signed(tx, 1));
    const result = f.svm.sendTransaction(tx);
    assert.ok(!('err' in result), 'err' in result ? result.toString() : '');
    assert.ok(result.computeUnitsConsumed() < 200_000n, 'fits implicit single-instruction compute budget');
    const state = squads.accounts.Multisig.deserialize(f.svm.getAccount(new PublicKey(prepared.multisig))!.data)[0];
    assert.ok(state.configAuthority.equals(PublicKey.default), 'autonomous');
    assert.equal(state.timeLock, 900);
    assert.equal(state.threshold, 2);
    assert.ok(state.createKey.equals(createKey));
    assert.ok(state.rentCollector?.equals(squads.getVaultPda({ multisigPda: new PublicKey(prepared.multisig), index: 0 })[0]));
    assert.equal(state.transactionIndex.toString(), '0');
    assert.equal(state.staleTransactionIndex.toString(), '0');
    const masks = new Map(state.members.map(m => [m.key.toBase58(), m.permissions.mask]));
    assert.deepEqual(masks, new Map([[f.args.creator, 7], [voter, 6], [agent, 1]]));
    assert.equal(f.svm.getAccount(treasury)!.lamports - treasuryBefore, fee);
    assert.deepEqual(f.reads, [[SQUADS.programConfig.toBase58(), f.args.creator]]);
    tx.message.recentBlockhash = Keypair.generate().publicKey.toBase58();
    assert.equal(signed(tx, 1), false, 'rebuilding the message requires a new create signature');
  });
});

test('fresh create key for every build; explicit zero, null and custom collector are preserved', async t => {
  const f = fixture();
  const seen = new Set<string>();
  for (const rentCollector of [null, Keypair.generate().publicKey.toBase58()]) await t.test(String(rentCollector), async () => {
    const prepared = await f.builders.createSquadron({ ...f.args, timeLockSec: 0, rentCollector });
    assert.ok(!seen.has(prepared.multisig));
    seen.add(prepared.multisig);
    const tx = decode(prepared.txB64);
    tx.sign([f.wallet]);
    const result = f.svm.sendTransaction(tx);
    assert.ok(!('err' in result), 'err' in result ? result.toString() : '');
    const state = squads.accounts.Multisig.deserialize(f.svm.getAccount(new PublicKey(prepared.multisig))!.data)[0];
    assert.equal(state.timeLock, 0);
    assert.equal(state.rentCollector?.toBase58() ?? null, rentCollector);
  });
});

test('runtime omissions use the published defaults; extra config authority cannot create a controlled squadron', async () => {
  const f = fixture();
  const { timeLockSec: _timeLock, rentCollector: _collector, ...required } = f.args;
  const prepared = await f.builders.createSquadron({ ...required, configAuthority: f.args.creator } as unknown as CreateSquadronArgs);
  const tx = decode(prepared.txB64);
  tx.sign([f.wallet]);
  const result = f.svm.sendTransaction(tx);
  assert.ok(!('err' in result), 'err' in result ? result.toString() : '');
  const state = squads.accounts.Multisig.deserialize(f.svm.getAccount(new PublicKey(prepared.multisig))!.data)[0];
  assert.equal(state.timeLock, SQUADRON_CREATE_DEFAULTS.timeLockSec);
  assert.ok(state.rentCollector?.equals(squads.getVaultPda({ multisigPda: new PublicKey(prepared.multisig), index: 0 })[0]));
  assert.ok(state.configAuthority.equals(PublicKey.default));
});

test('reads the current fee and treasury on every build and compares balances above 2^53 exactly', async () => {
  const f = fixture();
  const initial = await f.builders.createSquadron(f.args);
  const balance = f.svm.getAccount(f.wallet.publicKey)!.lamports;
  const fee = 9_007_199_254_740_993n;
  const treasury = f.setFee(fee);
  f.svm.airdrop(f.wallet.publicKey, fee - balance - 1n);
  await assert.rejects(f.builders.createSquadron(f.args), /Insufficient funds for creation fee: 9007199254740993/);
  f.svm.airdrop(f.wallet.publicKey, 1n);
  const latest = await f.builders.createSquadron(f.args);
  assert.notEqual(latest.multisig, initial.multisig);
  const tx = decode(latest.txB64);
  const ix = tx.message.compiledInstructions[0]!;
  assert.equal(tx.message.staticAccountKeys[ix.accountKeyIndexes[1]!]!.toBase58(), treasury.toBase58());
  assert.equal(f.reads.length, 3);
});

test('rejects invalid membership, time locks, signing keys and packets before returning a signature', async t => {
  const f = fixture();
  const edits: [string, Record<string, unknown>][] = [
    ['duplicate member', { members: [f.args.members[0], f.args.members[0]] }],
    ['no initiator', { members: f.args.members.map(m => ({ ...m, initiate: false })) }],
    ['no executor', { members: f.args.members.map(m => ({ ...m, execute: false })) }],
    ['no voter', { members: f.args.members.map(m => ({ ...m, vote: false })) }],
    ['no members', { members: [] }], ['zero threshold', { threshold: 0 }], ['threshold exceeds voters', { threshold: 2 }],
    ['negative lock', { timeLockSec: -1 }], ['fractional lock', { timeLockSec: 0.5 }], ['null lock', { timeLockSec: null }],
    ['excessive lock', { timeLockSec: 7_776_001 }], ['invalid member address', { members: [{ ...f.args.members[0], key: 'invalid' }] }],
    ['invalid collector', { rentCollector: 'invalid' }], ['off-curve creator', { creator: SQUADS.programConfig.toBase58() }],
    ['oversized creation', { members: Array.from({ length: 30 }, () => ({ ...f.args.members[0], key: Keypair.generate().publicKey.toBase58() })) }],
  ];
  for (const [name, edit] of edits) await t.test(name, async () => {
    await assert.rejects(f.builders.createSquadron({ ...f.args, ...edit } as CreateSquadronArgs));
  });
  await assert.rejects(prepareCreation(f.rpc, f.args, f.wallet.publicKey), /separate create signing key/);
});

test('refuses mismatched, missing, misbound and invalid verified creation accounts', async t => {
  const f = fixture();
  const original = await f.rpc.readVerified([SQUADS.programConfig.toBase58(), f.args.creator]);
  const modified = (edit: Partial<AccountInfo>, index = 0) => ({ ...original,
    accounts: original.accounts.map((a, i) => i === index ? { ...a!, ...edit } : a) });
  const configData = Buffer.from(original.accounts[0]!.dataB64, 'base64');
  const badDisc = Buffer.from(configData); badDisc[0] = badDisc[0]! ^ 255;
  const cases: [string, Awaited<ReturnType<Rpc['readVerified']>>][] = [
    ['endpoint mismatch', { ...original, read: { ...original.read, match: false } }],
    ['same endpoint twice', { ...original, read: { ...original.read, endpoints: ['local:first', 'local:first'] } }],
    ['empty endpoint', { ...original, read: { ...original.read, endpoints: ['', 'local:second'] } }],
    ['missing config', { ...original, accounts: [null, original.accounts[1]!] }],
    ['missing creator', { ...original, accounts: [original.accounts[0]!, null] }],
    ['wrong account order', { ...original, accounts: [...original.accounts].reverse() }],
    ['wrong account count', { ...original, accounts: original.accounts.slice(0, 1) }],
    ['foreign config owner', modified({ owner: PublicKey.default.toBase58() })],
    ['executable config', modified({ executable: true })], ['wrong discriminator', modified({ dataB64: badDisc.toString('base64') })],
    ['truncated config', modified({ dataB64: configData.subarray(0, 79).toString('base64') })],
    ['malformed base64', modified({ dataB64: '*' })], ['invalid slot', modified({ slot: -1 })],
    ['foreign creator owner', modified({ owner: squads.PROGRAM_ID.toBase58() }, 1)],
    ['executable creator', modified({ executable: true }, 1)], ['invalid lamports', modified({ lamports: '1.5' }, 1)],
  ];
  for (const [name, value] of cases) await t.test(name, async () => {
    const rpc = { ...f.rpc, readVerified: async () => value };
    await assert.rejects(createSquadsCreateBuilders(rpc).createSquadron(f.args));
  });
});

test('missing creator account reports insufficient funds separately from missing ProgramConfig', async () => {
  const f = fixture();
  const original = await f.rpc.readVerified([SQUADS.programConfig.toBase58(), f.args.creator]);
  const missingCreatorRpc = { ...f.rpc, readVerified: async () => ({ ...original, accounts: [original.accounts[0]!, null] }) };
  await assert.rejects(createSquadsCreateBuilders(missingCreatorRpc).createSquadron(f.args), /Insufficient funds: creator account/i);
  const missingConfigRpc = { ...f.rpc, readVerified: async () => ({ ...original, accounts: [null, original.accounts[1]!] }) };
  await assert.rejects(createSquadsCreateBuilders(missingConfigRpc).createSquadron(f.args), /ProgramConfig account must exist/i);
});

test('rejects stale blockhash context and invalid expiry', async t => {
  const f = fixture();
  const block = await f.rpc.getLatestBlockhash({ minContextSlot: 0 });
  for (const edit of [{ slot: block.slot - 1 }, { lastValidBlockHeight: -1 }, { blockhash: 'invalid' }]) {
    await t.test(JSON.stringify(edit), async () => {
      const rpc = { ...f.rpc, getLatestBlockhash: async () => ({ ...block, ...edit }) };
      await assert.rejects(createSquadsCreateBuilders(rpc).createSquadron(f.args));
    });
  }
});

/** What the creator was shown: the `multisig_create_v2` arguments without the memo, encoded by the SDK from the form input. */
function shownCreation(args: CreateSquadronArgs, createKey: PublicKey): SignIntent {
  const [multisigPda] = squads.getMultisigPda({ createKey });
  const rentCollector = args.rentCollector === 'vault0' ? squads.getVaultPda({ multisigPda, index: 0 })[0]
    : args.rentCollector === null || args.rentCollector === undefined ? null : new PublicKey(args.rentCollector);
  const [bytes] = squads.generated.multisigCreateArgsV2Beet.serialize({ configAuthority: null, threshold: args.threshold,
    members: args.members.map(m => ({ key: new PublicKey(m.key),
      permissions: { mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0) } })),
    timeLock: args.timeLockSec ?? SQUADRON_CREATE_DEFAULTS.timeLockSec, rentCollector, memo: null });
  assert.equal(bytes[bytes.length - 1], 0, 'memo None is the last byte');
  return { action: 'squadron.create', multisig: multisigPda.toBase58(), vaultIndex: null, transactionIndex: null,
    payloadHash: createHash('sha256').update(bytes.subarray(0, bytes.length - 1)).digest('hex') };
}

test('every creation verifies with txcheck against the form the creator saw', async t => {
  const f = fixture();
  const voter = Keypair.generate().publicKey.toBase58();
  const variants: [string, CreateSquadronArgs][] = [
    ['defaults', f.args],
    ['two voters, no lock, no collector', { ...f.args, threshold: 2, timeLockSec: 0, rentCollector: null,
      members: [...f.args.members, { key: voter, initiate: false, vote: true, execute: false, kind: 'human' }] }],
    ['custom collector', { ...f.args, rentCollector: Keypair.generate().publicKey.toBase58() }],
  ];
  for (const [name, args] of variants) await t.test(name, async () => {
    // The device stage with a create key the test holds, signed exactly as createSquadron signs it.
    const createKey = Keypair.generate();
    const prepared = await prepareCreation(f.rpc, args, createKey.publicKey);
    const tx = decode(prepared.txB64);
    tx.sign([createKey]);
    const signedTx = { ...prepared, txB64: Buffer.from(tx.serialize()).toString('base64') };
    const result = verifyPrepared(signedTx, args.creator, shownCreation(args, createKey.publicKey));
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.refusal));
    const other = verifyPrepared(signedTx, args.creator, shownCreation({ ...args, threshold: 1, members: f.args.members,
      timeLockSec: 1 }, createKey.publicKey));
    assert.equal(other.ok, false, 'a different form is refused');
  });
  // The public builder holds its create key; the device shows the squadron its signed create key derives.
  const prepared = await f.builders.createSquadron(f.args);
  const tx = decode(prepared.txB64);
  assert.ok(signed(tx, 1));
  const result = verifyPrepared(prepared, f.args.creator, shownCreation(f.args, tx.message.staticAccountKeys[1]!));
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.refusal));
});
