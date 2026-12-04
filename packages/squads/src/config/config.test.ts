import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { PreparedTxSchema } from '@opensquadron/contracts';
import type { AccountInfo, ConfigAction, CreateConfigProposalArgs } from '@opensquadron/contracts';
import { advance, approve, createVaultTransaction, makeSvm, requireSuccess, sendV0, setupMultisig } from '@opensquadron/testkit';
import { createSquadsConfigBuilders, loadSpendingLimitsVerified, loadSquadron } from '@opensquadron/squads';
import { accountFilters } from '../read/accounts.ts';
import { localRpc, submit, transfer } from '../write/support/chain.ts';

function fixture(timeLock = 0) {
  const svm = makeSvm();
  const owner = Keypair.generate(), other = Keypair.generate();
  const squad = setupMultisig(svm, { member: owner, timeLock, members: [owner, other].map(k =>
    ({ key: k.publicKey, permissions: squads.types.Permissions.all() })) });
  svm.airdrop(other.publicKey, 1_000_000_000n);
  const rpc = localRpc(svm);
  const multisig = squad.multisigPda.toBase58(), creator = owner.publicKey.toBase58();
  const addresses = new Set<string>();
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a ? { address, owner: a.owner.toBase58(), dataB64: a.data.toString('base64'), executable: a.executable,
      lamports: a.lamports.toString(), slot: Number(svm.getClock().slot) } : null;
  };
  rpc.getAccount = async address => account(address);
  rpc.getProgramAccounts = async (programId, filters, options) => {
    assert.equal(programId, squads.PROGRAM_ID.toBase58());
    assert.deepEqual(filters, accountFilters('SpendingLimit', multisig));
    assert.ok(options?.minContextSlot !== undefined);
    return [...addresses].flatMap(address => {
      const a = account(address); return a ? [a] : [];
    });
  };
  const secondReader = { ...rpc, endpoint: 'local:second',
    getProgramAccounts: (...args: Parameters<typeof rpc.getProgramAccounts>) => rpc.getProgramAccounts(...args) };
  const builders = createSquadsConfigBuilders(rpc, [rpc, secondReader]);
  const args = (actions: ConfigAction[], alsoApprove = true): CreateConfigProposalArgs => ({ multisig, creator, actions, alsoApprove });
  const execution = (index: string) => ({ multisig, index, member: creator });
  const stored = (index: string) => squads.accounts.ConfigTransaction.deserialize(svm.getAccount(
    squads.getTransactionPda({ multisigPda: squad.multisigPda, index: BigInt(index) })[0])!.data)[0];
  const proposal = (index: string) => squads.accounts.Proposal.deserialize(svm.getAccount(
    squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(index) })[0])!.data)[0];
  const create = async (actions: ConfigAction[], alsoApprove = true) => {
    const tx = await builders.createConfigProposal(args(actions, alsoApprove));
    PreparedTxSchema.parse(tx);
    assert.equal(tx.purpose, 'proposal.create');
    submit(svm, tx, [owner]);
    return tx.transactionIndex!;
  };
  const execute = async (index: string) => {
    const tx = await builders.execute(execution(index));
    PreparedTxSchema.parse(tx);
    assert.deepEqual(tx.squadsInstructions, ['config_transaction_execute']);
    assert.deepEqual(tx.requiredSigners, [creator]);
    submit(svm, tx, [owner]);
    assert.equal(proposal(index).status.__kind, 'Executed');
    return loadSquadron(rpc, multisig);
  };
  const addLimit = (members = [other.publicKey.toBase58()], period: 'oneTime' | 'day' | 'week' | 'month' = 'day', mint = 'SOL') => {
    const createKey = Keypair.generate().publicKey;
    const address = squads.getSpendingLimitPda({ multisigPda: squad.multisigPda, createKey })[0].toBase58();
    addresses.add(address);
    return { address, action: { op: 'addSpendingLimit' as const, createKey: createKey.toBase58(), vaultIndex: 0, mint,
      amount: '18446744073709551615', period, members, destinations: [owner.publicKey.toBase58()] } };
  };
  return { svm, squad, owner, other, rpc, multisig, creator, builders, args, execution, stored, proposal,
    create, execute, addLimit, account, secondReader, snapshot: () => loadSquadron(rpc, multisig) };
}

test('all seven config actions execute and change the chain snapshot', async t => {
  const added = Keypair.generate().publicKey.toBase58();
  const cases: { name: string; action: (f: ReturnType<typeof fixture>) => ConfigAction; check: (s: Awaited<ReturnType<ReturnType<typeof fixture>['snapshot']>>) => void }[] = [
    { name: 'add member with Initiate only', action: () => ({ op: 'addMember', newMember: { key: added, initiate: true, vote: false, execute: false } }),
      check: s => assert.deepEqual(s.members.find(m => m.key === added), { key: added, initiate: true, vote: false, execute: false, kind: 'human' }) },
    { name: 'remove member', action: f => ({ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }), check: s => assert.equal(s.members.length, 1) },
    { name: 'threshold', action: () => ({ op: 'changeThreshold', newThreshold: 2 }), check: s => assert.equal(s.threshold, 2) },
    { name: 'time lock', action: () => ({ op: 'setTimeLock', newTimeLock: 60 }), check: s => assert.equal(s.timeLockSec, 60) },
    { name: 'rent collector', action: f => ({ op: 'setRentCollector', newRentCollector: f.squad.vaultPda.toBase58() }),
      check: s => assert.equal(s.rentCollector, s.vaults[0]!.address) },
    { name: 'clear rent collector', action: () => ({ op: 'setRentCollector', newRentCollector: null }), check: s => assert.equal(s.rentCollector, null) },
  ];
  for (const c of cases) await t.test(c.name, async () => {
    const f = fixture();
    const before = await f.snapshot();
    const index = await f.create([c.action(f)]);
    assert.equal(f.proposal(index).status.__kind, 'Approved');
    const after = await f.execute(index);
    c.check(after);
    assert.notDeepEqual(after, before);
  });
  for (const period of ['oneTime', 'day', 'week', 'month'] as const) await t.test(`add and remove ${period} spending limit, exact u64`, async () => {
    const f = fixture();
    const mint = period === 'week' ? Keypair.generate().publicKey.toBase58() : 'SOL';
    const limit = f.addLimit(undefined, period, mint);
    const after = await f.execute(await f.create([limit.action]));
    assert.deepEqual(after.spendingLimits, [{ address: limit.address, vaultIndex: 0, mint, amount: limit.action.amount,
      remaining: limit.action.amount, period, members: limit.action.members, destinations: limit.action.destinations }]);
    assert.equal((await f.execute(await f.create([{ op: 'removeSpendingLimit', spendingLimit: limit.address }]))).spendingLimits.length, 0);
    assert.equal(f.svm.getAccount(new PublicKey(limit.address)), null);
  });
});

test('member removal bundles every naming limit, preserves unrelated limits and avoids duplicate removals', async () => {
  const f = fixture();
  const key = f.other.publicKey.toBase58();
  const one = f.addLimit(), shared = f.addLimit([key, f.creator]), unrelated = f.addLimit([f.creator]);
  for (const limit of [one, shared, unrelated]) await f.execute(await f.create([limit.action]));
  const index = await f.create([{ op: 'removeMember', oldMember: key }, { op: 'removeSpendingLimit', spendingLimit: one.address }]);
  assert.deepEqual(f.stored(index).actions.map(a => a.__kind), ['RemoveMember', 'RemoveSpendingLimit', 'RemoveSpendingLimit']);
  const cleanup = f.stored(index).actions[2]!;
  assert.equal(cleanup.__kind === 'RemoveSpendingLimit' && cleanup.spendingLimit.toBase58(), shared.address);
  const after = await f.execute(index);
  assert.equal(after.members.some(m => m.key === key), false);
  assert.deepEqual(after.spendingLimits.map(l => l.address), [unrelated.address]);
  assert.equal(f.svm.getAccount(new PublicKey(one.address)), null);
  assert.equal(f.svm.getAccount(new PublicKey(shared.address)), null);
});

test('a new allowance in the removal proposal is also removed atomically', async () => {
  const f = fixture();
  const limit = f.addLimit();
  const index = await f.create([limit.action, { op: 'removeMember', oldMember: f.other.publicKey.toBase58() }]);
  assert.deepEqual(f.stored(index).actions.map(a => a.__kind), ['AddSpendingLimit', 'RemoveMember', 'RemoveSpendingLimit']);
  const snapshot = await f.execute(index);
  assert.equal(snapshot.spendingLimits.length, 0);
  assert.equal(snapshot.members.length, 1);
});

test('execution rechecks limits added after proposal creation and refuses an orphan', async () => {
  const f = fixture();
  const removal = await f.create([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }]);
  const limit = f.addLimit();
  await f.execute(await f.create([limit.action]));
  assert.equal(f.proposal(removal).status.__kind, 'Approved');
  await assert.rejects(f.builders.execute(f.execution(removal)), /Orphaned spending limit: rebuild/);
  assert.equal((await f.snapshot()).members.length, 2);
  assert.ok(f.svm.getAccount(new PublicKey(limit.address)));
});

test('permission changes remove then re-add the member and clean its allowances', async () => {
  const f = fixture(), key = f.other.publicKey.toBase58();
  const limit = f.addLimit();
  await f.execute(await f.create([limit.action]));
  const snapshot = await f.execute(await f.create([{ op: 'removeMember', oldMember: key },
    { op: 'addMember', newMember: { key, initiate: true, vote: false, execute: false } }]));
  assert.equal(snapshot.members.find(m => m.key === key)?.vote, false);
  assert.equal(snapshot.members.length, 2);
  assert.equal(snapshot.spendingLimits.length, 0);
});

test('normal votes and zero-lock approve-and-execute work for config proposals', async () => {
  const f = fixture();
  const index = await f.create([{ op: 'setRentCollector', newRentCollector: null }], false);
  assert.equal(f.proposal(index).status.__kind, 'Active');
  await assert.rejects(f.builders.vote({ ...f.execution(index), vote: 'reject', andExecute: true }), /approve vote/);
  const tx = await f.builders.vote({ ...f.execution(index), vote: 'approve', andExecute: true });
  assert.deepEqual(tx.squadsInstructions, ['proposal_approve', 'config_transaction_execute']);
  submit(f.svm, tx, [f.owner]);
  assert.equal(f.proposal(index).status.__kind, 'Executed');
  const second = await f.create([{ op: 'setRentCollector', newRentCollector: f.creator }], false);
  submit(f.svm, await f.builders.vote({ ...f.execution(second), vote: 'approve' }), [f.owner]);
  assert.equal((await f.execute(second)).rentCollector, f.creator);
});

test('time lock, stale config, member permissions and final invariants gate execution', async t => {
  await t.test('time lock', async () => {
    const f = fixture(60);
    const index = await f.create([{ op: 'setRentCollector', newRentCollector: null }], false);
    await assert.rejects(f.builders.vote({ ...f.execution(index), vote: 'approve', andExecute: true }), /time lock 0/);
    submit(f.svm, await f.builders.vote({ ...f.execution(index), vote: 'approve' }), [f.owner]);
    await assert.rejects(f.builders.execute(f.execution(index)), /Simulation failed/);
    advance(f.svm, { secs: 60n });
    assert.equal((await f.execute(index)).rentCollector, null);
  });
  await t.test('approved config becomes stale', async () => {
    const f = fixture();
    const first = await f.create([{ op: 'setRentCollector', newRentCollector: null }]);
    await f.execute(await f.create([{ op: 'changeThreshold', newThreshold: 2 }]));
    assert.equal(f.proposal(first).status.__kind, 'Approved');
    await assert.rejects(f.builders.execute(f.execution(first)), /Stale config/);
  });
  await t.test('invariant failure rolls back', async () => {
    const f = fixture();
    const index = await f.create([{ op: 'changeThreshold', newThreshold: 3 }]);
    await assert.rejects(f.builders.execute(f.execution(index)), /Simulation failed/);
    assert.equal((await f.snapshot()).threshold, 1);
    assert.equal(f.proposal(index).status.__kind, 'Approved');
  });
  await t.test('Initiate only member creates but cannot approve or execute', async () => {
    const f = fixture(), agent = Keypair.generate();
    f.svm.airdrop(agent.publicKey, 1_000_000_000n);
    await f.execute(await f.create([{ op: 'addMember', newMember: { key: agent.publicKey.toBase58(), initiate: true, vote: false, execute: false } }]));
    const args = { ...f.args([{ op: 'setRentCollector', newRentCollector: null }], false), creator: agent.publicKey.toBase58() };
    await assert.rejects(f.builders.createConfigProposal({ ...args, alsoApprove: true }), /Simulation failed/);
    const tx = await f.builders.createConfigProposal(args);
    submit(f.svm, tx, [agent]);
    const index = tx.transactionIndex!;
    submit(f.svm, await f.builders.vote({ ...f.execution(index), vote: 'approve' }), [f.owner]);
    await assert.rejects(f.builders.execute({ ...f.execution(index), member: agent.publicKey.toBase58() }), /Simulation failed/);
    await f.execute(index);
  });
});

test('two voters must reach the current threshold before config execution', async () => {
  const f = fixture();
  await f.execute(await f.create([{ op: 'changeThreshold', newThreshold: 2 }]));
  const index = await f.create([{ op: 'setRentCollector', newRentCollector: null }]);
  assert.equal(f.proposal(index).status.__kind, 'Active');
  await assert.rejects(f.builders.execute(f.execution(index)), /Simulation failed/);
  requireSuccess(approve(f.svm, f.squad, BigInt(index), f.other));
  assert.equal((await f.execute(index)).rentCollector, null);
});

test('index collision rebuilds the config transaction and proposal PDAs', async () => {
  const f = fixture();
  f.rpc.beforeSimulation = () => {
    f.rpc.beforeSimulation = undefined;
    createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, f.other.publicKey)]);
  };
  const index = await f.create([{ op: 'setRentCollector', newRentCollector: null }]);
  assert.equal(index, '2');
  assert.equal(f.rpc.simulations, 2);
  await f.execute(index);
});

test('mismatched endpoints, missing receipts and refused discovery stop before signing', async t => {
  for (const which of ['mismatch', 'same endpoints', 'missing receipt', 'wrong account', 'stale account', 'discovery failure', 'duplicate discovery'] as const) {
    await t.test(which, async () => {
      const f = fixture();
      const base = f.rpc.readVerified.bind(f.rpc);
      f.rpc.readVerified = async (addresses, options) => {
        const result = await base(addresses, options);
        if (which === 'mismatch') result.read.match = false;
        if (which === 'same endpoints') result.read.endpoints = ['local:first', 'local:first/'];
        if (which === 'missing receipt') result.read.accounts = [];
        if (which === 'wrong account' && result.accounts[0]) result.accounts[0].address = f.creator;
        if (which === 'stale account' && result.accounts[0]) result.accounts[0].slot = -1;
        return result;
      };
      if (which === 'discovery failure') f.rpc.getProgramAccounts = async () => { throw new Error('Query refused'); };
      if (which === 'duplicate discovery') f.rpc.getProgramAccounts = async () => [f.account(f.multisig)!, f.account(f.multisig)!];
      await assert.rejects(f.builders.createConfigProposal(f.args([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }])));
      assert.equal(f.rpc.simulations, 0);
    });
  }
});

test('spending limit discovery mismatches stop even if individual account reads agree', async () => {
  const f = fixture(), limit = f.addLimit();
  await f.execute(await f.create([limit.action]));
  f.secondReader.getProgramAccounts = async () => [];
  await assert.rejects(f.builders.createConfigProposal(f.args([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }])), /discovery endpoints did not match/);
});

test('member removal requires the same two pinned discovery endpoints as account verification', async t => {
  for (const which of ['missing readers', 'same reader', 'different pair'] as const) await t.test(which, async () => {
    const f = fixture();
    const readers = which === 'missing readers' ? undefined : which === 'same reader' ? [f.rpc, f.rpc] as const
      : [f.rpc, { ...f.secondReader, endpoint: 'local:third' }] as const;
    const builders = createSquadsConfigBuilders(f.rpc, readers);
    await assert.rejects(builders.createConfigProposal(f.args([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }])),
      /two pinned|verified RPC pair/);
    assert.equal(f.rpc.simulations, 0);
  });
});

test('both enumeration and re-read must carry valid spending limit data from this multisig', async t => {
  for (const which of ['enumeration bytes', 'reread mismatch', 'reread missing', 'reread wrong owner', 'reread foreign multisig'] as const) await t.test(which, async () => {
    const f = fixture(), limit = f.addLimit();
    await f.execute(await f.create([limit.action]));
    const baseline = f.rpc.simulations;
    if (which === 'enumeration bytes') {
      const base = f.secondReader.getProgramAccounts;
      f.secondReader.getProgramAccounts = async (...args) => (await base(...args)).map(a => ({ ...a, lamports: '1' }));
    } else if (which === 'reread wrong owner' || which === 'reread foreign multisig') {
      const key = new PublicKey(limit.address), account = f.svm.getAccount(key)!;
      if (which === 'reread wrong owner') f.svm.setAccount(key, { ...account, owner: PublicKey.default });
      else {
        const data = Buffer.from(account.data); data.set(f.owner.publicKey.toBytes(), 8);
        f.svm.setAccount(key, { ...account, data });
      }
    } else {
      const base = f.rpc.readVerified.bind(f.rpc);
      f.rpc.readVerified = async (addresses, options) => {
        const result = await base(addresses, options);
        if (addresses.includes(limit.address)) {
          if (which === 'reread mismatch') result.read.match = false;
          else result.accounts = result.accounts.map(a => a?.address === limit.address ? null : a);
        }
        return result;
      };
    }
    await assert.rejects(f.builders.createConfigProposal(f.args([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }])));
    assert.equal(f.rpc.simulations, baseline);
  });
});

test('execution also requires agreeing discovery endpoints', async () => {
  const f = fixture(), limit = f.addLimit();
  await f.execute(await f.create([limit.action]));
  const index = await f.create([{ op: 'removeMember', oldMember: f.other.publicKey.toBase58() }]);
  f.secondReader.getProgramAccounts = async () => [];
  await assert.rejects(f.builders.execute(f.execution(index)), /discovery endpoints did not match/);
  assert.equal(f.proposal(index).status.__kind, 'Approved');
});

test('controlled multisigs and exhausted u64 indexes refuse config creation', async t => {
  for (const which of ['controlled', 'exhausted'] as const) await t.test(which, async () => {
    const f = fixture();
    const account = f.svm.getAccount(f.squad.multisigPda)!;
    const data = Buffer.from(account.data);
    if (which === 'controlled') data.set(f.owner.publicKey.toBytes(), 40);
    else data.writeBigUInt64LE((1n << 64n) - 1n, 78);
    f.svm.setAccount(f.squad.multisigPda, { ...account, data });
    await assert.rejects(f.builders.createConfigProposal(f.args([{ op: 'setRentCollector', newRentCollector: null }])),
      which === 'controlled' ? /autonomous multisig/ : /index exhausted/);
    assert.equal(f.rpc.simulations, 0);
  });
});

test('malformed identities and config outer preludes are refused', async () => {
  const f = fixture();
  const index = await f.create([{ op: 'setRentCollector', newRentCollector: null }]);
  await assert.rejects(f.builders.execute({ ...f.execution(index), prelude: { instructions: [], lookupTables: [], computeUnitLimit: 1 } }), /outer prelude/);
  const [transaction] = squads.getTransactionPda({ multisigPda: f.squad.multisigPda, index: BigInt(index) });
  const raw = f.svm.getAccount(transaction)!;
  const corrupt = Buffer.from(raw.data);
  corrupt.set(f.owner.publicKey.toBytes(), 8);
  f.svm.setAccount(transaction, { ...raw, data: corrupt });
  await assert.rejects(f.builders.execute(f.execution(index)), /identity mismatch/);
});

test('oversized cleanup refuses the packet instead of splitting the atomic config proposal', async () => {
  const f = fixture();
  const actions: ConfigAction[] = Array.from({ length: 40 }, () => ({ op: 'setRentCollector', newRentCollector: Keypair.generate().publicKey.toBase58() }));
  await assert.rejects(f.builders.createConfigProposal(f.args(actions)), /1232-byte packet limit/);
  assert.equal(f.rpc.simulations, 0);
});

test('config builders retain the vault execute path', async () => {
  const f = fixture();
  f.svm.airdrop(f.squad.vaultPda, 10_000_000n);
  const transaction = createVaultTransaction(f.svm, f.squad, [transfer(f.squad.vaultPda, f.other.publicKey)]);
  requireSuccess(sendV0(f.svm, f.owner, [f.owner], [squads.instructions.proposalCreate({ multisigPda: f.squad.multisigPda,
    transactionIndex: transaction.idx, creator: f.owner.publicKey })], 'proposal_create'));
  advance(f.svm);
  const tx = await f.builders.vote({ ...f.execution(transaction.idx.toString()), vote: 'approve', andExecute: true });
  assert.deepEqual(tx.squadsInstructions, ['proposal_approve', 'vault_transaction_execute']);
  submit(f.svm, tx, [f.owner]);
  assert.equal(f.proposal(transaction.idx.toString()).status.__kind, 'Executed');
});

// Signing-path review QA-03a, BLOCKER-4c: a signing device decodes config proposals with spending limits it verified.
test('verified spending limits equal the chain, need the verified pair, and stop on a discovery mismatch', async () => {
  const f = fixture(), limit = f.addLimit();
  const slot = () => Number(f.svm.getClock().slot);
  assert.deepEqual(await loadSpendingLimitsVerified(f.rpc, [f.rpc, f.secondReader], f.multisig, slot()), []);
  await f.execute(await f.create([limit.action]));
  const views = await loadSpendingLimitsVerified(f.rpc, [f.rpc, f.secondReader], f.multisig, slot());
  assert.deepEqual(views, (await f.snapshot()).spendingLimits);
  assert.deepEqual(views.map(v => [v.address, v.members]), [[limit.address, [f.other.publicKey.toBase58()]]]);
  await assert.rejects(loadSpendingLimitsVerified(f.rpc, undefined, f.multisig, slot()), /two pinned/);
  await assert.rejects(loadSpendingLimitsVerified(f.rpc, [f.rpc, { ...f.secondReader, endpoint: 'local:third' }], f.multisig, slot()), /verified RPC pair/);
  f.secondReader.getProgramAccounts = async () => [];
  await assert.rejects(loadSpendingLimitsVerified(f.rpc, [f.rpc, f.secondReader], f.multisig, slot()), /discovery endpoints did not match/);
});
