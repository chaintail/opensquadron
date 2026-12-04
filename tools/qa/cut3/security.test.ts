import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as squads from '@sqds/multisig';
import { PublicKey } from '@solana/web3.js';
import { chain } from './local-chain.ts';
import { observation } from './fixtures.ts';

test('orphaned spending limit: member removal revokes every naming allowance', async () => {
  const f = chain();
  const removed = f.departing.publicKey.toBase58();
  const sole = f.allowance([removed]), shared = f.allowance([removed, f.creator]);
  const unrelated = f.allowance([f.creator]);
  for (const item of [sole, shared, unrelated]) await f.execute(await f.create([item.action]));
  const index = await f.create([{ op: 'removeMember', oldMember: removed }]);
  await f.execute(index);
  const state = squads.accounts.Multisig.deserialize(f.svm.getAccount(f.squad.multisigPda)!.data)[0];
  assert.equal(state.members.some(member => member.key.toBase58() === removed), false);
  const survivors = [sole, shared].filter(item => f.account(item.address) !== null).map(item => item.address);
  observation('orphaned-spending-limit', { removedMemberAbsent: true, namingAllowances: 2, survivingAllowances: survivors.length });
  assert.deepEqual(survivors, [], 'QA09C_ORPHAN: removed key still has a spending allowance');
  const retained = squads.accounts.SpendingLimit.deserialize(f.svm.getAccount(new PublicKey(unrelated.address))!.data)[0];
  assert.deepEqual(retained.members.map(member => member.toBase58()), [f.creator]);
});

test('orphaned spending limit: execute refuses an allowance added after review', async () => {
  const f = chain();
  const index = await f.create([{ op: 'removeMember', oldMember: f.departing.publicKey.toBase58() }]);
  const late = f.allowance([f.departing.publicKey.toBase58()]);
  await f.execute(await f.create([late.action]));
  await assert.rejects(f.builders.execute({ multisig: f.multisig, member: f.creator, index }), /Orphaned spending limit: rebuild/);
  assert.ok(f.account(late.address));
});
