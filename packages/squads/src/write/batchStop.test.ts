import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { Rpc, VerifiedRead } from '@opensquadron/contracts';
import { advance, approve, makeSvm, nextTxPda, sendV0, setupMultisig } from '@opensquadron/testkit';
import { BatchCancellationResizeRequired, batchCancellationNeedsResize, prepareBatchStopVote } from '@opensquadron/squads';
import { submit, transfer } from './support/chain.ts';
import { FIRST, SECOND, pairedRpc } from './support/endpoints.ts';
import type { PairOptions } from './support/endpoints.ts';

const { instructions, types } = squads;
const key = (member: Keypair) => member.publicKey.toBase58();

function fixture() {
  const svm = makeSvm();
  const one = Keypair.generate(), two = Keypair.generate(), three = Keypair.generate(), agent = Keypair.generate();
  const squad = setupMultisig(svm, { member: one, threshold: 2, members: [
    ...[one, two, three].map(member => ({ key: member.publicKey, permissions: types.Permissions.all() })),
    { key: agent.publicKey, permissions: types.Permissions.fromPermissions([types.Permission.Initiate]) },
  ] });
  for (const other of [two, three, agent]) svm.airdrop(other.publicKey, 100_000_000n);
  const { multisigPda, vaultPda } = squad;
  const { idx, proposalPda, transactionPda } = nextTxPda(squad);
  const creator = one.publicKey;
  const addresses = [multisigPda, proposalPda, transactionPda].map(k => k.toBase58());
  const send = (ix: TransactionInstruction) => {
    assert(sendV0(svm, one, [one], [ix]).ok, 'Fixture instruction failed');
    advance(svm);
  };
  send(instructions.batchCreate({ multisigPda, creator, batchIndex: idx, vaultIndex: 0 }));
  send(instructions.proposalCreate({ multisigPda, creator, transactionIndex: idx, isDraft: true }));
  send(instructions.batchAddTransaction({
    multisigPda, member: creator, batchIndex: idx, transactionIndex: 1, vaultIndex: 0, ephemeralSigners: 0,
    transactionMessage: new TransactionMessage({ payerKey: vaultPda, recentBlockhash: svm.latestBlockhash(),
      instructions: [transfer(vaultPda, three.publicKey)] }),
  }));
  send(instructions.proposalActivate({ multisigPda, member: creator, transactionIndex: idx }));
  const rpc = pairedRpc(svm);
  const review = async (vote: 'reject' | 'cancel', voter = one, reader: Rpc = rpc) => ({
    multisig: addresses[0]!, index: idx.toString(), member: key(voter), vote, reviewed: (await reader.readVerified(addresses)).read,
  });
  const proposal = () => squads.accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0];
  const accept = () => {
    assert(approve(svm, squad, idx, one).ok && approve(svm, squad, idx, two).ok);
    assert.equal(proposal().status.__kind, 'Approved');
  };
  const configure = (action: squads.types.ConfigAction) => {
    const transactionIndex = idx + 1n;
    send(instructions.configTransactionCreate({ multisigPda, creator, transactionIndex, actions: [action] }));
    send(instructions.proposalCreate({ multisigPda, creator, transactionIndex }));
    assert(approve(svm, squad, transactionIndex, one).ok && approve(svm, squad, transactionIndex, two).ok);
    send(instructions.configTransactionExecute({ multisigPda, member: creator, transactionIndex, rentPayer: creator }));
  };
  return { svm, squad, one, two, three, agent, idx, addresses, rpc, review, proposal, accept, configure };
}

function inspect(tx: Awaited<ReturnType<typeof prepareBatchStopVote>>, expected: TransactionInstruction, price = 10_000n) {
  const wire = VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64'));
  assert.equal(wire.signatures.length, 1);
  assert(wire.signatures[0]!.every(b => b === 0));
  assert.deepEqual(tx.requiredSigners, [tx.feePayer]);
  assert.equal(tx.purpose, 'proposal.vote');
  assert.deepEqual(tx.preludePrograms, []);
  assert.equal(wire.message.addressTableLookups.length, 0);
  const decoded = TransactionMessage.decompile(wire.message);
  const only = decoded.instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
  assert.equal(only.length, 1);
  assert(only[0]!.programId.equals(squads.PROGRAM_ID));
  assert.deepEqual(only[0]!.keys.map(k => k.pubkey.toBase58()), expected.keys.map(k => k.pubkey.toBase58()));
  assert(only[0]!.data.equals(expected.data));
  assert.equal(expected.data.length, 9);
  assert.equal(expected.data[8], 0);
  const fee = decoded.instructions.find(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3);
  assert.equal(fee?.data.readBigUInt64LE(1), price);
}

test('a rejection may replace an approval, and another rejection reaches the three-voter cutoff', async () => {
  const f = fixture();
  assert(approve(f.svm, f.squad, f.idx, f.one).ok);
  const first = await prepareBatchStopVote(f.rpc, await f.review('reject'));
  inspect(first, instructions.proposalReject({ multisigPda: f.squad.multisigPda, member: f.one.publicKey, transactionIndex: f.idx }));
  assert.deepEqual(first.squadsInstructions, ['proposal_reject']);
  submit(f.svm, first, [f.one]);
  assert.equal(f.proposal().status.__kind, 'Active');
  assert.equal(f.proposal().approved.length, 0);
  assert.equal(f.proposal().rejected.length, 1);
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('reject')), /new rejection/);
  submit(f.svm, await prepareBatchStopVote(f.rpc, await f.review('reject', f.two)), [f.two]);
  assert.equal(f.proposal().status.__kind, 'Rejected');
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('reject', f.three)));
});

test('cancel v2 needs two votes and charges no additional proposal rent when allocated', async () => {
  const f = fixture();
  f.accept();
  const proposalBalance = () => f.svm.getAccount(new PublicKey(f.addresses[1]!))!.lamports;
  const rent = proposalBalance();
  const first = await prepareBatchStopVote(f.rpc, await f.review('cancel'));
  inspect(first, instructions.proposalCancelV2({ multisigPda: f.squad.multisigPda, member: f.one.publicKey, transactionIndex: f.idx }));
  assert.deepEqual(first.squadsInstructions, ['proposal_cancel_v2']);
  submit(f.svm, first, [f.one]);
  assert.equal(f.proposal().status.__kind, 'Approved');
  assert.equal(f.proposal().cancelled.length, 1);
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('cancel')), /new cancellation/);
  submit(f.svm, await prepareBatchStopVote(f.rpc, await f.review('cancel', f.two)), [f.two]);
  assert.equal(f.proposal().status.__kind, 'Cancelled');
  assert.equal(proposalBalance(), rent);
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('cancel', f.three)));
});

test('a new threshold stops stale rejection but governs cancellation of a stale approval', async () => {
  const active = fixture();
  active.configure({ __kind: 'ChangeThreshold', newThreshold: 3 });
  await assert.rejects(prepareBatchStopVote(active.rpc, await active.review('reject')), /current active/);
  const f = fixture();
  f.accept();
  const old = await f.review('cancel');
  f.configure({ __kind: 'ChangeThreshold', newThreshold: 3 });
  await assert.rejects(prepareBatchStopVote(f.rpc, old), /changed/);
  for (const voter of [f.one, f.two, f.three]) {
    assert.equal(f.proposal().status.__kind, 'Approved');
    submit(f.svm, await prepareBatchStopVote(f.rpc, await f.review('cancel', voter)), [voter]);
  }
  assert.equal(f.proposal().status.__kind, 'Cancelled');
});

test('growing the roster can charge the voter rent, so the builder declines before simulation', async () => {
  const f = fixture();
  f.accept();
  const proposal = () => f.svm.getAccount(new PublicKey(f.addresses[1]!))!;
  const initial = proposal();
  assert.equal(initial.data.length, 70 + 96 * 4);
  assert(!batchCancellationNeedsResize(initial.data.length, 4));
  assert(batchCancellationNeedsResize(initial.data.length - 1, 4));
  assert.throws(() => batchCancellationNeedsResize(0, 0));
  f.configure({ __kind: 'AddMember', newMember: { key: Keypair.generate().publicKey, permissions: types.Permissions.all() } });
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('cancel')), BatchCancellationResizeRequired);
  // Independently inspect what the unguarded SDK would do in this disposable ledger.
  const before = f.svm.getAccount(f.one.publicKey)!.lamports;
  const ix = instructions.proposalCancelV2({ multisigPda: f.squad.multisigPda, member: f.one.publicKey, transactionIndex: f.idx });
  assert(sendV0(f.svm, f.one, [f.one], [ix]).ok);
  const after = proposal();
  assert.equal(after.data.length, 70 + 96 * 5);
  const increase = f.svm.minimumBalanceForRentExemption(after.data.length) - initial.lamports;
  assert(increase > 0n);
  assert.equal(after.lamports - initial.lamports, increase);
  assert.equal(before - f.svm.getAccount(f.one.publicKey)!.lamports, increase + 5_000n);
});

test('unknown input, non-voters, positive actions and the wrong proposal phase never yield a transaction', async () => {
  const f = fixture();
  const a = await f.review('reject');
  for (const change of [
    { vote: 'approve' }, { vote: 'execute' }, { vote: 'vote' }, { andExecute: false }, { andExecute: true }, { memo: 'x' },
    { instructions: [] }, { accounts: [] }, { vote: 'cancel' }, { member: key(f.agent) }, { member: key(Keypair.generate()) },
    { member: f.addresses[2] }, { member: PublicKey.default.toBase58() }, { index: '01' }, { index: '0' },
    { index: '18446744073709551616' }, { index: '2' }, { multisig: f.addresses[1] }, { reviewed: undefined },
  ]) await assert.rejects(prepareBatchStopVote(f.rpc, { ...a, ...change } as typeof a));
  await assert.rejects(prepareBatchStopVote(f.rpc, a, { simulate: false } as never));
  await assert.rejects(prepareBatchStopVote(f.rpc, a, { priorityFee: { memo: 'x' } } as never));
  await assert.rejects(prepareBatchStopVote(f.rpc, a, { maxPriorityFeeLamports: -1n }));
  f.accept();
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('reject')));
  await assert.rejects(prepareBatchStopVote(f.rpc, await f.review('cancel', f.agent)));
});

test('ordered reviewed and fresh receipts must bind the same pair, all three account hashes and a minimum slot', async () => {
  const f = fixture();
  const a = await f.review('reject');
  const malformed: ((r: VerifiedRead) => void)[] = [
    r => { r.match = false; }, r => { r.endpoints[0] = r.endpoints[1]; },
    r => { r.endpoints = ['https://one.example.com/', 'https://two.example.com/']; },
    r => { r.endpoints[0] = 'https://elsewhere.example/'; }, r => { r.endpoints[0] = 'http://bad.example/'; },
    r => { r.accounts.pop(); }, r => { r.accounts.push(r.accounts[0]!); }, r => { r.accounts.reverse(); },
    r => { r.accounts[1] = r.accounts[0]!; }, r => { r.accounts[0]!.slot = 0; }, r => { r.accounts[0]!.slot = -1; },
    r => { r.accounts[1]!.slot += 1; }, r => { r.accounts[2]!.dataHash = 'f'.repeat(64); },
  ];
  for (const alter of malformed) {
    const changed = structuredClone(a);
    alter(changed.reviewed);
    await assert.rejects(prepareBatchStopVote(f.rpc, changed));
    const rpc = pairedRpc(f.svm);
    const read = rpc.readVerified.bind(rpc);
    rpc.readVerified = async (keys, opts) => {
      const response = await read(keys, opts);
      alter(response.read);
      return response;
    };
    await assert.rejects(prepareBatchStopVote(rpc, a));
  }
  const forged = structuredClone(a);
  forged.reviewed.accounts[2]!.dataHash = '0'.repeat(64);
  const read = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (keys, opts) => ({ ...await read(keys, opts), read: forged.reviewed });
  await assert.rejects(prepareBatchStopVote(f.rpc, forged), /changed/);
});

test('snapshot the reviewed vote and exact fee envelope before either read and carry the minimum slot forward', async () => {
  const f = fixture();
  const a = await f.review('reject');
  const original = a.reviewed.accounts[0]!.slot;
  a.reviewed.endpoints = [SECOND.slice(0, -1), FIRST.slice(0, -1)];
  a.reviewed.accounts[0]!.slot--;
  advance(f.svm);
  const minimums: (number | undefined)[] = [];
  const read = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (keys, options) => {
    minimums.push(options?.minContextSlot);
    return read(keys, options);
  };
  const options = { priorityFee: { floorMicroLamports: '17555' }, maxPriorityFeeLamports: 500_000n };
  const promise = prepareBatchStopVote(f.rpc, a, options);
  a.vote = 'cancel';
  a.member = key(f.two);
  a.reviewed.accounts.length = 0;
  a.reviewed.endpoints[0] = 'https://other.example/';
  options.priorityFee.floorMicroLamports = '9';
  options.maxPriorityFeeLamports = 0n;
  const tx = await promise;
  assert.deepEqual(minimums, [original, original + 1]);
  assert.equal(tx.feePayer, key(f.one));
  inspect(tx, instructions.proposalReject({ multisigPda: f.squad.multisigPda, member: f.one.publicKey, transactionIndex: f.idx }), 17_555n);
});

test('a missing account, a disagreement or a changed paired result cannot pass, even with matching receipt hashes', async () => {
  const f = fixture();
  const a = await f.review('reject');
  for (const selected of f.addresses) {
    const rpc = (override: PairOptions['override']) => pairedRpc(f.svm, { override });
    await assert.rejects(prepareBatchStopVote(rpc((_e, k, raw) => k === selected ? null : raw), a));
    await assert.rejects(prepareBatchStopVote(rpc((_e, k, raw) => k === selected && raw ? { ...raw, executable: true } : raw), a));
    await assert.rejects(prepareBatchStopVote(rpc((_e, k, raw) => k === selected && raw ? { ...raw, owner: PublicKey.default.toBase58() } : raw), a));
    await assert.rejects(prepareBatchStopVote(rpc((e, k, raw) => e === FIRST && k === selected ? null : raw), a));
    const altered = rpc((_e, k, raw) => {
      if (k === selected && raw) raw.data[0] = 0;
      return raw;
    });
    await assert.rejects(prepareBatchStopVote(altered, await f.review('reject', f.one, altered)), /discriminator/);
  }
  f.rpc.readVerified = async () => { throw new Error('Offline'); };
  await assert.rejects(prepareBatchStopVote(f.rpc, a), /Offline/);
});

test('an invalid parent, progress, vault or governance is refused even if both readers repeat it', async () => {
  const f = fixture();
  for (const [index, alter] of [
    [0, (b: Buffer) => b.writeUInt16LE(0, 72)], // invalid threshold
    [0, (b: Buffer) => b.writeBigUInt64LE(0n, 78)], // impossible sequence
    [1, (b: Buffer) => { b[57] = b[57]! ^ 1; }], // proposal bump
    [1, (b: Buffer) => b.writeBigUInt64LE(3n, 40)],
    [2, (b: Buffer) => { b[80] = b[80]! ^ 1; }], // batch bump
    [2, (b: Buffer) => { b[82] = b[82]! ^ 1; }], // vault bump
    [2, (b: Buffer) => b.writeUInt32LE(0, 83)],
    [2, (b: Buffer) => b.writeUInt32LE(1, 87)],
    [2, (b: Buffer) => { b.writeUInt32LE(7, 83); b.writeUInt32LE(3, 87); }], // active but partly executed
  ] as const) {
    const rpc = pairedRpc(f.svm, { override: (_e, k, raw) => {
      if (raw && k === f.addresses[index]) alter(raw.data);
      return raw;
    } });
    let simulated = false;
    rpc.simulate = async () => { simulated = true; throw new Error('Unexpected simulation'); };
    await assert.rejects(prepareBatchStopVote(rpc, await f.review('reject', f.one, rpc)));
    assert(!simulated);
  }
});

test('a reviewed 3 of 7 cannot be prepared after a fourth execution or another vote, including during simulation', async () => {
  const f = fixture();
  f.accept();
  let step = 3;
  const rpc = pairedRpc(f.svm, { override: (_e, k, raw) => {
    if (raw && k === f.addresses[2]) {
      raw.data.writeUInt32LE(7, 83);
      raw.data.writeUInt32LE(step, 87);
    }
    return raw;
  } });
  const a = await f.review('cancel', f.one, rpc);
  step = 4;
  await assert.rejects(prepareBatchStopVote(rpc, a), /changed/);
  step = 3;
  const simulate = rpc.simulate.bind(rpc);
  rpc.simulate = async (...args) => { const result = await simulate(...args); step++; return result; };
  await assert.rejects(prepareBatchStopVote(rpc, a), /changed/);
  const current = await f.review('cancel');
  submit(f.svm, await prepareBatchStopVote(f.rpc, await f.review('cancel', f.two)), [f.two]);
  await assert.rejects(prepareBatchStopVote(f.rpc, current), /changed/);
});
