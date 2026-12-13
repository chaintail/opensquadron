import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { accounts, instructions, types } from '@sqds/multisig';
import type { AccountInfo, ProposalView, Rpc, VerifiedRead } from '@opensquadron/contracts';
import { verifiedDataHash } from '@opensquadron/contracts';
import { approve, createVaultTransaction, makeSvm, propose, requireSuccess, setupMultisig } from '@opensquadron/testkit';
import { nestedVoteCandidate, readNestedVote, type NestedVote } from '@opensquadron/squads';
import { pageAddresses, proposalViews } from './page.ts';

const ballots = {
  approve: instructions.proposalApprove, reject: instructions.proposalReject,
  cancel: instructions.proposalCancel, cancelV2: instructions.proposalCancelV2,
};

type Result = Awaited<ReturnType<Rpc['readVerified']>>;

/** A local program writes every account. Only the RPC envelope and the host pair are synthetic. */
async function fixture(choice: NestedVote['choice'] = 'approve', mode?: 'loop' | 'ephemeral' | 'absent' | 'nonvoter') {
  const svm = makeSvm(), lead = Keypair.generate(), deputy = Keypair.generate(), owner = Keypair.generate();
  const all = types.Permissions.all(), voteOnly = types.Permissions.fromPermissions([types.Permission.Vote]);
  const committee = setupMultisig(svm, {
    member: lead, threshold: 2, timeLock: 60,
    members: [{ key: lead.publicKey, permissions: all }, { key: deputy.publicKey, permissions: voteOnly }],
  });
  const treasury = setupMultisig(svm, {
    member: owner, threshold: 2, timeLock: 120,
    members: [{ key: owner.publicKey, permissions: all },
      ...(mode === 'absent' ? [] : [{ key: committee.vaultPda,
        permissions: mode === 'nonvoter' ? types.Permissions.fromPermissions([types.Permission.Execute]) : voteOnly }]),
      { key: Keypair.generate().publicKey, permissions: voteOnly }],
  });
  svm.airdrop(deputy.publicKey, 5_000_000n);
  const recipient = Keypair.generate().publicKey;
  const payment = SystemProgram.transfer({ fromPubkey: treasury.vaultPda, toPubkey: recipient, lamports: 1_000_000n });
  createVaultTransaction(svm, treasury, [payment]);
  const link = createVaultTransaction(svm, treasury, [mode === 'loop' ? instructions.proposalReject({
    multisigPda: committee.multisigPda, member: treasury.vaultPda, transactionIndex: 1n,
  }) : payment]);
  requireSuccess(propose(svm, treasury));
  requireSuccess(approve(svm, treasury));
  const ballot = ballots[choice]({ multisigPda: treasury.multisigPda, transactionIndex: link.idx, member: committee.vaultPda });
  const vote = createVaultTransaction(svm, committee, [ballot], { ephemeralSigners: mode === 'ephemeral' ? 1 : 0 });
  requireSuccess(propose(svm, committee));
  requireSuccess(approve(svm, committee));
  requireSuccess(approve(svm, committee, vote.idx, deputy));
  const base = pageAddresses(committee.multisigPda.toBase58(), [vote.idx.toString()]);
  const target = pageAddresses(treasury.multisigPda.toBase58(), [link.idx.toString()]);
  const slot = Number(svm.getClock().slot);
  function read(keys: string[], at: number): AccountInfo[] {
    return keys.map(address => {
      const a = svm.getAccount(new PublicKey(address))!;
      return { address, slot: at, owner: a.owner.toBase58(), executable: a.executable,
        lamports: a.lamports.toString(), dataB64: a.data.toString('base64') };
    });
  }
  async function result(rows: AccountInfo[]): Promise<Result> {
    const evidence = await Promise.all(rows.map(async ({ address, slot, dataB64 }) =>
      ({ address, slot, dataHash: await verifiedDataHash(Buffer.from(dataB64, 'base64')) })));
    return { accounts: rows, read: { accounts: evidence, match: true, endpoints: ['https://first.invalid', 'https://second.invalid'] } };
  }
  const [source] = proposalViews(base[0]!, [vote.idx.toString()], await result(read(base, slot)), slot);
  assert.ok(source);
  const action = { kind: 'unknown' as const, programId: ballot.programId.toBase58(), dataHex: ballot.data.toString('hex'),
    accounts: ballot.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })) };
  const view = { ...source, actions: [action] };
  const calls: { keys: string[]; floor: number | undefined }[] = [];
  function rpc(
    mutate?: (rows: AccountInfo[], pass: number) => void,
    fault?: (value: Result, pass: number) => void,
  ): Pick<Rpc, 'readVerified'> {
    let pass = 0;
    return { readVerified: async (keys, options) => {
      calls.push({ keys, floor: options?.minContextSlot });
      assert.equal(options?.commitment, 'confirmed');
      const rows = read(keys, slot + ++pass);
      mutate?.(rows, pass);
      const value = await result(rows);
      fault?.(value, pass);
      return value;
    } };
  }
  return { source, view, calls, rpc, base, target, committee, treasury, recipient, slot };
}

for (const choice of Object.keys(ballots) as NestedVote['choice'][]) {
  test(`recognizes the SDK ${choice} with exact vault and different target index, in two reads`, async () => {
    const f = await fixture(choice);
    const vote = { choice, vault: f.committee.vaultPda.toBase58(), multisig: f.target[0], proposal: f.target[1] };
    assert.deepEqual(nestedVoteCandidate(f.source), vote);
    const result = await readNestedVote(f.rpc(), f.view);
    assert.deepEqual(result.vote, vote);
    const { source, target } = result;
    assert.deepEqual([source.index, source.threshold, source.approved.length, source.status, source.timeLockSec],
      ['1', 2, 2, 'approved', 60]);
    assert.deepEqual([target.index, target.threshold, target.rejectCutoff, target.approved.length, target.status, target.timeLockSec],
      ['2', 2, 2, 1, 'active', 120]);
    assert.equal(result.membership, 'voter');
    assert.deepEqual(result.payment, { vault: f.treasury.vaultPda.toBase58(), recipient: f.recipient.toBase58(), lamports: '1000000' });
    assert.deepEqual(f.calls, [{ keys: f.target.slice(0, 2), floor: f.slot }, { keys: [...f.base, ...f.target], floor: f.slot + 1 }]);
    assert.equal(result.read.accounts.length, 6);
    assert.ok(result.read.accounts.every(a => a.slot === f.slot + 2));
  });
}

test('distinguishes a removed signer and a member without Vote permission', async () => {
  for (const role of ['absent', 'nonvoter'] as const) {
    const f = await fixture('approve', role);
    assert.equal((await readNestedVote(f.rpc(), f.view)).membership, role);
  }
});

test('strict compact recognition refuses extra bytes, actions, aliases and swapped or weakened authority', async () => {
  const { source, view, rpc, calls } = await fixture('cancelV2');
  const bytes = Buffer.from(source.innerMessageB64!, 'base64');
  function changed(mutate: (m: types.TransactionMessage, ix: types.CompiledMsInstruction) => void) {
    const [m] = types.transactionMessageBeet.deserialize(bytes);
    mutate(m, m.instructions[0]!);
    return { ...source, innerMessageB64: types.transactionMessageBeet.serialize(m)[0].toString('base64') };
  }
  const cases: ProposalView[] = [
    { ...source, vaultIndex: 1 }, { ...source, kind: 'batch' }, { ...source, index: '2' },
    { ...source, innerMessageB64: Buffer.concat([bytes, Buffer.of(0)]).toString('base64') },
    { ...view, actions: [...view.actions, ...view.actions] },
    { ...view, actions: [{ ...view.actions[0]!, dataHex: '00' }] },
    { ...view, actions: [{ ...view.actions[0]!, accounts: view.actions[0]!.accounts.map(k => ({ ...k, isWritable: true })) }] },
    changed(m => m.numSigners++), changed(m => m.numWritableSigners--), changed(m => m.numWritableNonSigners++),
    changed((m, ix) => m.instructions.push(ix)), changed((_, ix) => ix.programIdIndex++),
    changed((_, ix) => ix.data[0] = ix.data[0]! ^ 1), changed((_, ix) => ix.data.push(0)),
    changed((_, ix) => ix.data[8] = 1), changed((_, ix) => ix.accountIndexes.reverse()),
    changed((_, ix) => ix.accountIndexes.pop()), changed((_, ix) => ix.accountIndexes.push(0)),
    changed(m => m.accountKeys[2] = Keypair.generate().publicKey), changed(m => m.accountKeys[4] = Keypair.generate().publicKey),
    changed(m => m.accountKeys[3] = new PublicKey(source.multisig)), changed(m => m.accountKeys[3] = m.accountKeys[1]!),
    changed(m => m.accountKeys.push(Keypair.generate().publicKey)),
    changed(m => m.addressTableLookups.push({ accountKey: Keypair.generate().publicKey, writableIndexes: [2], readonlyIndexes: [] })),
  ];
  for (const candidate of cases) {
    assert.equal(nestedVoteCandidate(candidate), null);
    await assert.rejects(readNestedVote(rpc(), candidate));
  }
  assert.equal(calls.length, 0);
});

test('unverified, stale, duplicated, incomplete or substituted evidence cannot produce a link', async () => {
  const f = await fixture();
  const read = f.source.read, first = read.accounts[0]!;
  const cases: VerifiedRead[] = [
    { ...read, match: false }, { ...read, accounts: read.accounts.slice(0, 2) },
    { ...read, accounts: [...read.accounts, first] }, { ...read, endpoints: [read.endpoints[0], read.endpoints[0] + '/alias'] },
    { ...read, accounts: [{ ...first, slot: 0 }, ...read.accounts.slice(1)] },
  ];
  for (const evidence of cases) await assert.rejects(readNestedVote(f.rpc(), { ...f.source, read: evidence }));
  assert.equal(f.calls.length, 0);
  for (const fault of [
    (r: Result) => { r.read.endpoints[1] = 'https://untrusted.invalid'; },
    (r: Result) => { r.read.match = false; }, (r: Result) => { r.read.accounts[0]!.dataHash = '0'.repeat(64); },
    (r: Result) => { r.read.accounts.pop(); }, (r: Result) => { r.accounts.reverse(); }, (r: Result) => { r.accounts[0] = null; },
  ]) {
    for (const pass of [1, 2]) await assert.rejects(readNestedVote(f.rpc(undefined, (r, n) => { if (pass === n) fault(r); }), f.view));
  }
  for (const patch of [{ threshold: 1 }, { stale: true }, { approved: [] }, { statusAt: 1 }, { creator: f.target[0]! }]) {
    await assert.rejects(readNestedVote(f.rpc(), { ...f.view, ...patch }), /differs from the selected view/);
  }
  for (let i = 0; i < 5; i++) {
    await assert.rejects(readNestedVote(f.rpc((rows, pass) => {
      if (pass === 2) rows[i]!.dataB64 = Buffer.concat([Buffer.from(rows[i]!.dataB64, 'base64'), Buffer.of(0)]).toString('base64');
    }), f.view), /context changed/);
  }
  await assert.rejects(readNestedVote(f.rpc(rows => { rows[0]!.slot = f.slot - 1; }), f.view), /slot/);
  await assert.rejects(readNestedVote(f.rpc(rows => { rows[0]!.owner = SystemProgram.programId.toBase58(); }), f.view), /owner/);
  await assert.rejects(readNestedVote(f.rpc(rows => { rows[1]!.executable = true; }), f.view), /owner/);
  await assert.rejects(readNestedVote(f.rpc((rows, pass) => {
    if (pass !== 2) return;
    const account = rows[5]!;
    const tx = accounts.VaultTransaction.deserialize(Buffer.from(account.dataB64, 'base64'))[0];
    account.dataB64 = accounts.VaultTransaction.fromArgs({ ...tx, vaultBump: tx.vaultBump ^ 1 }).serialize()[0].toString('base64');
  }), f.view), /signer/);
});

test('stops on indirect loops, extra signer capacity, and a cancelled read', async () => {
  for (const mode of ['loop', 'ephemeral'] as const) {
    const f = await fixture('approve', mode);
    await assert.rejects(readNestedVote(f.rpc(), f.view), /linked vault message|vault signer/);
  }
  const f = await fixture();
  const controller = new AbortController();
  const result = readNestedVote({ readVerified: () => new Promise(() => {}) }, f.view, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});
test('linked amounts remain exact above the JS integer range and generic actions have no inferred value', async () => {
  const f = await fixture();
  const substitute = (transform: (tx: accounts.VaultTransaction) => Uint8Array) => f.rpc((rows, pass) => {
    if (pass === 2) {
      const row = rows[5]!;
      const tx = accounts.VaultTransaction.deserialize(Buffer.from(row.dataB64, 'base64'))[0];
      row.dataB64 = Buffer.from(transform(tx)).toString('base64');
    }
  });
  const large = await readNestedVote(substitute(tx => {
    const data = Buffer.from(tx.message.instructions[0]!.data);
    data.writeBigUInt64LE(9007199254740993n, 4);
    tx.message.instructions[0]!.data.set(data);
    return tx.serialize()[0];
  }), f.view);
  assert.equal(large.payment?.lamports, '9007199254740993');
  const config = await readNestedVote(substitute(tx =>
    accounts.ConfigTransaction.fromArgs({ ...tx, actions: [{ __kind: 'ChangeThreshold', newThreshold: 1 }] }).serialize()[0]
  ), f.view);
  assert.equal(config.target.kind, 'config');
  assert.equal(config.payment, undefined);
  const generic = await readNestedVote(substitute(tx => {
    tx.message.accountKeys[2] = Keypair.generate().publicKey;
    return tx.serialize()[0];
  }), f.view);
  assert.equal(generic.target.kind, 'vault');
  assert.equal(generic.payment, undefined);
  await assert.rejects(readNestedVote(substitute(tx => Buffer.concat([tx.serialize()[0], Buffer.of(0)])), f.view), /Unexpected/);
  await assert.rejects(readNestedVote(substitute(tx => {
    tx.message.instructions.push(tx.message.instructions[0]!);
    return tx.serialize()[0];
  }), f.view), /Unsupported/);
});
