import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { PreparedTxSchema } from '@opensquadron/contracts';
import type { PreparedTx, SignIntent } from '@opensquadron/contracts';
import { verifyPrepared } from '@opensquadron/txcheck';
import { advance, approve, createVaultTransaction, execute, makeSvm, requireSuccess, sendV0, setupMultisig, SQUADS } from '@opensquadron/testkit';
import { createSquadsCloseBuilders } from '@opensquadron/squads';
import { accountData, localRpc, plan, submit, transfer, vaultMessage } from '../write/support/chain.ts';

type Kind = 'vault' | 'config';
type Status = 'absent' | 'Draft' | 'Active' | 'Approved' | 'Rejected' | 'Cancelled' | 'Executed';

function fixture() {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const squad = setupMultisig(svm);
  const payer = Keypair.generate();
  svm.airdrop(payer.publicKey, 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const rpc = localRpc(svm);
  const builders = createSquadsCloseBuilders(rpc);
  const send = (...instructions: TransactionInstruction[]) => {
    const result = requireSuccess(sendV0(svm, squad.member, [squad.member], instructions));
    advance(svm);
    return result;
  };
  const config = (actions: squads.types.ConfigAction[]) => {
    const idx = squad.index + 1n;
    send(squads.instructions.configTransactionCreate({ multisigPda: squad.multisigPda,
      transactionIndex: idx, creator: squad.member.publicKey, actions }));
    squad.index = idx;
    return { idx, transactionPda: squads.getTransactionPda({ multisigPda: squad.multisigPda, index: idx })[0],
      proposalPda: squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: idx })[0] };
  };
  const propose = (idx: bigint, isDraft = false) => send(squads.instructions.proposalCreate({
    multisigPda: squad.multisigPda, transactionIndex: idx, creator: squad.member.publicKey, isDraft }));
  const configExecute = (idx: bigint) => send(squads.instructions.configTransactionExecute({
    multisigPda: squad.multisigPda, transactionIndex: idx, member: squad.member.publicKey, rentPayer: squad.member.publicKey }));
  const change = (action: squads.types.ConfigAction) => {
    const { idx } = config([action]);
    propose(idx);
    requireSuccess(approve(svm, squad, idx));
    configExecute(idx);
  };
  // What a member is shown before closing: the payload this fixture created, encoded by the SDK.
  const shownPayload = (kind: Kind, actions: squads.types.ConfigAction[]) => kind === 'vault'
    ? vaultMessage(squad.vaultPda, plan(transfer(squad.vaultPda, squad.member.publicKey)))
    : (([bytes]) => bytes.subarray(0, bytes.length - 1))(squads.generated.configTransactionCreateArgsBeet.serialize({ actions, memo: null }));
  const create = async (kind: Kind, status: Status) => {
    const actions: squads.types.ConfigAction[] = [{ __kind: 'SetRentCollector', newRentCollector: squad.member.publicKey }];
    const target = { ...(kind === 'vault'
      ? createVaultTransaction(svm, squad, [transfer(squad.vaultPda, squad.member.publicKey)])
      : config(actions)), payload: shownPayload(kind, actions) };
    if (status === 'absent') return target;
    propose(target.idx, status === 'Draft');
    if (status === 'Approved' || status === 'Cancelled' || status === 'Executed') requireSuccess(approve(svm, squad, target.idx));
    if (status === 'Rejected') send(squads.instructions.proposalReject({
      multisigPda: squad.multisigPda, transactionIndex: target.idx, member: squad.member.publicKey }));
    if (status === 'Cancelled') send(squads.instructions.proposalCancelV2({
      multisigPda: squad.multisigPda, transactionIndex: target.idx, member: squad.member.publicKey }));
    if (status === 'Executed') {
      if (kind === 'vault') requireSuccess(await execute(svm, squad, { transactionIndex: target.idx }));
      else configExecute(target.idx);
    }
    return target;
  };
  const args = (idx: bigint) => ({ multisig: squad.multisigPda.toBase58(), index: idx.toString(), payer: payer.publicKey.toBase58() });
  const closeInstruction = (kind: Kind, idx: bigint) => (kind === 'vault'
    ? squads.instructions.vaultTransactionAccountsClose : squads.instructions.configTransactionAccountsClose)({
      multisigPda: squad.multisigPda, transactionIndex: idx,
      rentCollector: squads.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0].rentCollector!,
    });
  const balance = (key: PublicKey) => svm.getAccount(key)?.lamports ?? 0n;
  const checkClose = async (kind: Kind, target: Awaited<ReturnType<typeof create>>, collector = squad.member.publicKey) => {
    const rent = balance(target.transactionPda) + balance(target.proposalPda);
    const before = balance(collector);
    const payerBefore = balance(payer.publicKey);
    const shownAccount = accountData(svm, target.transactionPda);
    const tx = PreparedTxSchema.parse(await builders.close(args(target.idx)));
    const intent: SignIntent = { action: 'close', multisig: squad.multisigPda.toBase58(), vaultIndex: kind === 'vault' ? 0 : null,
      transactionIndex: target.idx.toString(), payloadHash: createHash('sha256').update(target.payload).digest('hex') };
    const checked = verifyPrepared(tx, payer.publicKey.toBase58(), intent, { transactionAccount: shownAccount });
    assert.ok(checked.ok, checked.ok ? '' : JSON.stringify(checked.refusal));
    assert.equal(verifyPrepared(tx, payer.publicKey.toBase58(), { ...intent, payloadHash: '0'.repeat(64) },
      { transactionAccount: shownAccount }).ok, false, 'a different payload is refused');
    assert.equal(balance(collector), before, 'preparation cannot move rent');
    assert.ok(svm.getAccount(target.transactionPda));
    assert.equal(tx.purpose, 'accounts.close');
    assert.equal(tx.transactionIndex, target.idx.toString());
    assert.equal(tx.multisig, squad.multisigPda.toBase58());
    assert.deepEqual(tx.requiredSigners, [payer.publicKey.toBase58()]);
    assert.deepEqual(tx.preludePrograms, []);
    assert.deepEqual(tx.squadsInstructions, [`${kind}_transaction_accounts_close`]);
    const unsigned = VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64'));
    assert.ok(unsigned.signatures.every(signature => signature.every(byte => byte === 0)));
    const message = TransactionMessage.decompile(unsigned.message);
    assert.equal(message.instructions.length, 3);
    assert.deepEqual(message.instructions[2], closeInstruction(kind, target.idx));
    assert.equal(rpc.simulations, 1);
    submit(svm, tx, [payer]);
    assert.equal(svm.getAccount(target.transactionPda), null);
    assert.equal(svm.getAccount(target.proposalPda), null);
    assert.equal(balance(collector) - before, rent, 'all transaction and proposal rent reaches the configured collector');
    assert.ok(balance(payer.publicKey) < payerBefore, 'an unrelated wallet pays the fee');
    await assert.rejects(builders.close(args(target.idx)), /Account missing/);
    return tx;
  };
  return { svm, squad, payer, rpc, builders, create, args, send, change, closeInstruction, balance, checkClose };
}

test('executed proposal closes and all rent lands in the collector', async () => {
  const f = fixture();
  // The collector is vault 0, configured by a real local governance transaction.
  f.change({ __kind: 'SetRentCollector', newRentCollector: f.squad.vaultPda });
  const target = await f.create('vault', 'Executed');
  await f.checkClose('vault', target, f.squad.vaultPda);
});

test('vault and config closure status matrix agrees with the deployed Squads program', async t => {
  const statuses: Status[] = ['absent', 'Draft', 'Active', 'Approved', 'Rejected', 'Cancelled', 'Executed'];
  for (const kind of ['vault', 'config'] as const) for (const stale of [false, true]) for (const status of statuses) {
    await t.test(`${kind} ${status} ${stale ? 'stale' : 'current'}`, async () => {
      const f = fixture();
      const target = await f.create(kind, status);
      if (stale) f.change({ __kind: 'ChangeThreshold', newThreshold: 1 });
      const closable = ['Rejected', 'Cancelled', 'Executed'].includes(status)
        || (stale && (status !== 'Approved' || kind === 'config'));
      if (closable) await f.checkClose(kind, target);
      else {
        await assert.rejects(f.builders.close(f.args(target.idx)), /Cannot close/);
        assert.equal(f.rpc.simulations, 0);
        const before = f.balance(f.squad.member.publicKey);
        const result = sendV0(f.svm, f.payer, [f.payer], [f.closeInstruction(kind, target.idx)]);
        assert.equal(result.ok, false);
        assert.ok(result.logs.some(line => line.includes('InvalidProposalStatus')), 'on-chain refusal names the status constraint');
        assert.ok(f.svm.getAccount(target.transactionPda));
        assert.equal(f.balance(f.squad.member.publicKey), before);
      }
    });
  }
});

test('rent reclamation disabled fails before building or simulating', async () => {
  const f = fixture();
  const target = await f.create('vault', 'Rejected');
  f.change({ __kind: 'SetRentCollector', newRentCollector: null });
  await assert.rejects(f.builders.close(f.args(target.idx)), /Rent reclamation is disabled/);
  assert.equal(f.rpc.simulations, 0);
});

test('a stale approved vault can still execute after close is refused', async () => {
  const f = fixture();
  const target = await f.create('vault', 'Approved');
  f.change({ __kind: 'ChangeThreshold', newThreshold: 1 });
  await assert.rejects(f.builders.close(f.args(target.idx)), /Cannot close vault transaction: Approved \(stale\)/);
  requireSuccess(await execute(f.svm, f.squad, { transactionIndex: target.idx }));
  await f.checkClose('vault', target);
});

test('simulation failure returns no prepared transaction', async () => {
  const f = fixture();
  const target = await f.create('vault', 'Executed');
  f.rpc.simulate = async () => ({ err: 'InvalidRentCollector', logs: [], slot: Number(f.svm.getClock().slot) });
  await assert.rejects(f.builders.close(f.args(target.idx)), /Simulation failed/);
  assert.ok(f.svm.getAccount(target.transactionPda));
});

test('endpoint mismatch, duplicate hosts, missing receipts and account substitution stop closure', async t => {
  for (const corruption of ['mismatch', 'same endpoint', 'same host', 'missing hash', 'wrong hash', 'reordered', 'missing account'] as const) {
    await t.test(corruption, async () => {
      const f = fixture();
      const target = await f.create('vault', 'Executed');
      const verified = f.rpc.readVerified;
      f.rpc.readVerified = async (...args) => {
        const result = await verified(...args);
        if (corruption === 'mismatch') result.read.match = false;
        if (corruption === 'same endpoint') result.read.endpoints = ['https://rpc.example', 'https://rpc.example/'];
        if (corruption === 'same host') result.read.endpoints = ['https://rpc.example/one', 'https://rpc.example/two'];
        if (corruption === 'missing hash') result.read.accounts = [];
        if (corruption === 'wrong hash') result.read.accounts[0]!.dataHash = '0'.repeat(64);
        if (corruption === 'reordered') result.accounts.reverse();
        if (corruption === 'missing account') result.accounts.pop();
        return result;
      };
      await assert.rejects(f.builders.close(f.args(target.idx)), /Stop:|receipt|mismatch/i);
      assert.equal(f.rpc.simulations, 0);
    });
  }
});

test('malformed envelopes and identities are rejected before simulation', async t => {
  for (const corruption of ['owner', 'executable', 'discriminator', 'transaction index', 'transaction multisig', 'proposal index', 'proposal multisig', 'proposal bump', 'executing'] as const) {
    await t.test(corruption, async () => {
      const f = fixture();
      const target = await f.create('vault', 'Executed');
      const proposal = corruption.startsWith('proposal') || corruption === 'executing';
      const address = proposal ? target.proposalPda : target.transactionPda;
      const info = f.svm.getAccount(address)!;
      if (corruption === 'owner') info.owner = PublicKey.default;
      else if (corruption === 'executable') info.executable = true;
      else if (corruption === 'discriminator') info.data.fill(0, 0, 8);
      else if (proposal) {
        const state = squads.accounts.Proposal.deserialize(info.data)[0];
        info.data = squads.accounts.Proposal.fromArgs({ ...state,
          ...(corruption === 'proposal index' ? { transactionIndex: Number(target.idx + 1n) } : {}),
          ...(corruption === 'proposal multisig' ? { multisig: PublicKey.default } : {}),
          ...(corruption === 'proposal bump' ? { bump: (state.bump + 1) % 256 } : {}),
          ...(corruption === 'executing' ? { status: { __kind: 'Executing' as const } } : {}),
        }).serialize()[0];
      } else {
        const state = squads.accounts.VaultTransaction.deserialize(info.data)[0];
        info.data = squads.accounts.VaultTransaction.fromArgs({ ...state,
          ...(corruption === 'transaction index' ? { index: Number(target.idx + 1n) } : { multisig: PublicKey.default }),
        }).serialize()[0];
      }
      if (corruption === 'executable') {
        // The runtime refuses invalid executable accounts; inject the invalid RPC envelope instead.
        const verified = f.rpc.readVerified;
        f.rpc.readVerified = async (...args) => {
          const result = await verified(...args);
          result.accounts.find(account => account?.address === address.toBase58())!.executable = true;
          return result;
        };
      } else f.svm.setAccount(address, info);
      await assert.rejects(f.builders.close(f.args(target.idx)), /Invalid|identity|Cannot close/);
      assert.equal(f.rpc.simulations, 0);
    });
  }
});

test('invalid index and address inputs cannot produce a signing request', async () => {
  const f = fixture();
  const target = await f.create('vault', 'Executed');
  for (const index of ['0', '2', '-1', '01', '18446744073709551616', '1.0']) {
    await assert.rejects(f.builders.close({ ...f.args(target.idx), index }));
  }
  await assert.rejects(f.builders.close({ ...f.args(target.idx), payer: 'invalid' }));
  assert.equal(f.rpc.simulations, 0);
});

test('the close method has the frozen contract signature', () => {
  const builder: { close: (a: { multisig: string; index: string; payer: string }) => Promise<PreparedTx> } =
    createSquadsCloseBuilders({} as Parameters<typeof createSquadsCloseBuilders>[0]);
  assert.equal(typeof builder.close, 'function');
});
