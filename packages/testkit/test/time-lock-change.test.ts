import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { accounts, instructions } from '@sqds/multisig';
import { advance, approve, createVaultTransaction, execute, makeSvm, propose, requireSuccess, sendV0, setupMultisig, SQUADS } from '../src/index.ts';
import type { TransactionResult } from '../src/index.ts';

function locked(result: TransactionResult) {
  assert.equal(result.ok, false);
  assert.ok(result.logs.some(line => line.includes('TimeLockNotReleased')));
}

// Two approvals here are for two independent proposals. Both use a one-voter test multisig.
for (const delay of [0, 15, 90]) {
  test('a change to ' + delay + ' seconds waits the old delay and applies to an approved vault payment', async () => {
    const svm = makeSvm({ programs: [SQUADS.program] });
    const squad = setupMultisig(svm, { timeLock: 60 });
    svm.airdrop(squad.vaultPda, 10_000_000n);
    const recipient = Keypair.generate().publicKey;
    const change = { multisigPda: squad.multisigPda, transactionIndex: squad.index + 1n };
    const payers = [squad.member];
    requireSuccess(sendV0(svm, squad.member, payers, [instructions.configTransactionCreate({
      ...change, creator: squad.member.publicKey, actions: [{ __kind: 'SetTimeLock', newTimeLock: delay }],
    })]));
    squad.index = change.transactionIndex;
    advance(svm);
    requireSuccess(propose(svm, squad));
    requireSuccess(approve(svm, squad));
    const apply = () => sendV0(svm, squad.member, payers, [instructions.configTransactionExecute({
      ...change, member: squad.member.publicKey, rentPayer: squad.member.publicKey,
    })]);

    advance(svm, { secs: 30n });
    const payment = createVaultTransaction(svm, squad, [
      SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: recipient, lamports: 1_000_000n }),
    ]);
    requireSuccess(propose(svm, squad));
    requireSuccess(approve(svm, squad));
    advance(svm, { secs: 29n });
    locked(apply());
    locked(await execute(svm, squad));
    assert.equal(svm.getAccount(recipient), null);

    advance(svm, { secs: 1n });
    requireSuccess(apply());
    advance(svm);
    const state = accounts.Multisig.fromAccountInfo({ ...svm.getAccount(squad.multisigPda)!, lamports: 0 })[0];
    assert.equal(state.timeLock, delay);
    assert.ok(BigInt(state.staleTransactionIndex.toString()) >= payment.idx);
    if (delay === 90) {
      advance(svm, { secs: 59n });
      locked(await execute(svm, squad));
      advance(svm, { secs: 1n });
    }
    requireSuccess(await execute(svm, squad));
    assert.equal(svm.getAccount(recipient)?.lamports, 1_000_000n);
  });
}
