import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { simulateExecute, simulateInnerAsVault } from '@opensquadron/decode';
import { makeSvm, setupMultisig, advance } from '@opensquadron/testkit';
import {
  ALT_DEST_INDEX,
  ALT_SYSTEM_PROGRAM_INDEX,
  CONFIG_SET_RENT_COLLECTOR_BYTES,
  PROPOSAL_SINGLE_MEMBER_BYTES,
  SQUADS_PROGRAM_ID,
  TIMELOCK_SECONDS,
  TRANSFER_LAMPORTS,
  assertSame,
  buildAtomicRestoreRentCollectorIxs,
  buildCaseA,
  buildCaseB,
  buildVerifiedExecuteTransaction,
  checkCap,
  formatDiffCheck,
  hash,
  nativeInteger,
  parseTimeLockNotReleased,
  priorityFeeLamports,
  systemTransferInstruction,
} from './core.mjs';

function makeLocalRpc(svm) {
  const account = address => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? {
          address,
          owner: a.owner.toBase58(),
          lamports: a.lamports.toString(),
          executable: a.executable,
          dataB64: a.data.toString('base64'),
          slot: Number(svm.getClock().slot),
        }
      : null;
  };
  const unavailable = async () => {
    throw new Error('Unexpected RPC call');
  };
  return {
    endpoint: 'local://primary',
    getAccount: async a => account(a),
    getAccounts: async list => list.map(account),
    getProgramAccounts: unavailable,
    readVerified: async addresses => {
      const accounts = addresses.map(account);
      const slot = Number(svm.getClock().slot);
      return {
        accounts,
        read: {
          match: true,
          endpoints: ['local://primary', 'local://secondary'],
          accounts: addresses.map((address, i) => ({
            address,
            dataHash: hash(Buffer.from(accounts[i]?.dataB64 ?? '', 'base64')),
            slot,
          })),
        },
      };
    },
    getLatestBlockhash: async () => ({
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: 9999,
      slot: Number(svm.getClock().slot),
    }),
    simulate: async (base64, opts) => {
      const tx = VersionedTransaction.deserialize(Buffer.from(base64, 'base64'));
      tx.message.recentBlockhash = svm.latestBlockhash();
      const prev = svm.inner.getSigverify();
      svm.inner.setSigverify(Boolean(opts.sigVerify));
      try {
        const result = svm.inner.simulateVersionedTransaction(tx.serialize());
        const meta = result.meta();
        const logs = meta.logs();
        const slot = Number(svm.getClock().slot);
        if ('err' in result) {
          return {
            err: String(result.err()),
            logs,
            slot,
            unitsConsumed: Number(meta.computeUnitsConsumed()),
          };
        }
        const post = new Map(
          result.postAccounts().map(row => {
            const a = row.account();
            const address = new PublicKey(row.address).toBase58();
            const value =
              a.lamports() === 0n
                ? null
                : {
                    address,
                    owner: new PublicKey(a.owner()).toBase58(),
                    lamports: a.lamports().toString(),
                    executable: a.executable(),
                    dataB64: Buffer.from(a.data()).toString('base64'),
                    slot,
                  };
            return [address, value];
          }),
        );
        return {
          err: null,
          logs,
          slot,
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          accounts: opts.accounts?.map(a => (post.has(a) ? post.get(a) : account(a))),
        };
      } finally {
        svm.inner.setSigverify(prev);
      }
    },
    send: unavailable,
    getSignatureStatuses: unavailable,
  };
}

function sendSvm(svm, signer, instructions) {
  const message = new TransactionMessage({
    payerKey: signer.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...instructions],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([signer]);
  const bytes = tx.serialize();
  assert.ok(bytes.length <= 1232, `Transaction exceeded packet limit: ${bytes.length}`);
  const result = svm.sendTransaction(tx);
  if (typeof result.err === 'function') {
    throw new Error(`SVM tx failed: ${result.err().toString()}\n${result.meta().logs().join('\n')}`);
  }
  return { result, bytes: bytes.length };
}

function writeLookupTable(svm, key, addresses) {
  const data = Buffer.alloc(56 + addresses.length * 32);
  data.writeUInt32LE(1, 0);
  data.writeBigUInt64LE(18446744073709551615n, 4);
  data.writeBigUInt64LE(0n, 12);
  data[20] = 0;
  data[21] = 0; // authority = None (frozen)
  addresses.forEach((addr, idx) => data.set(addr.toBytes(), 56 + idx * 32));
  svm.setAccount(key, {
    data,
    lamports: 10_000_000n,
    owner: AddressLookupTableProgram.programId,
    executable: false,
  });
  return new AddressLookupTableAccount({
    key,
    state: AddressLookupTableAccount.deserialize(data),
  });
}

test('spending cap, priority fee bound, and endpoint mismatch enforcement', () => {
  assert.ok(priorityFeeLamports() <= 20_000n);
  checkCap({ sol: '9999999', usdc: '0' }, { sol: 1n, usdc: 0n });
  assert.throws(() => checkCap({ sol: '9999999', usdc: '0' }, { sol: 2n, usdc: 0n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: 0n, usdc: 1n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: -1n, usdc: 0n }), /Negative/);
  assert.throws(() => nativeInteger(Number.MAX_SAFE_INTEGER + 1), /Unsafe/);
  assertSame([{ data: 'AA', lamports: '1' }], [{ data: 'AA', lamports: '1' }]);
  assert.throws(() => assertSame([null], [{ data: 'AA' }]), /ENDPOINT_MISMATCH/);
});

test('TimeLockNotReleased parser binds code 6021 strictly to Squads invocation', () => {
  const real = parseTimeLockNotReleased({
    err: { InstructionError: [1, { Custom: 6021 }] },
    logs: [
      `Program ${SQUADS_PROGRAM_ID.toBase58()} invoke [1]`,
      'Program log: AnchorError thrown in programs/squads_multisig_program/src/instructions/vault_transaction_execute.rs:70. Error Code: TimeLockNotReleased. Error Number: 6021. Error Message: Proposal time lock has not been released.',
      `Program ${SQUADS_PROGRAM_ID.toBase58()} failed: custom program error: 0x1785`,
    ],
  });
  assert.equal(real.matched, true);
  assert.equal(real.decodeReason, 'locked');

  const spoofedMemo = parseTimeLockNotReleased({
    err: { InstructionError: [1, { Custom: 6021 }] },
    logs: [
      'Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]',
      'Program log: Error Code: TimeLockNotReleased. Error Number: 6021.',
      'Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr failed: custom program error: 0x1785',
    ],
  });
  assert.equal(spoofedMemo.matched, false);
});

test('offline LiteSVM covers (a) vault top-level transfer, (b) ALT program hoisting, and (c) R1 time-lock execute + atomic restore', async () => {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 0 });
  const rig = squad.member;
  const ms = squad.multisigPda;
  const vault = squad.vaultPda;
  svm.airdrop(vault, 4_089_400n);

  // Match R1 initial state: rentCollector = vault, timeLock = 0.
  sendSvm(svm, rig, [
    squads.instructions.configTransactionCreate({
      multisigPda: ms,
      transactionIndex: 1n,
      creator: rig.publicKey,
      actions: [{ __kind: 'SetRentCollector', newRentCollector: vault }],
    }),
    squads.instructions.proposalCreate({ multisigPda: ms, transactionIndex: 1n, creator: rig.publicKey }),
    squads.instructions.proposalApprove({ multisigPda: ms, transactionIndex: 1n, member: rig.publicKey }),
    squads.instructions.configTransactionExecute({ multisigPda: ms, transactionIndex: 1n, member: rig.publicKey }),
    squads.instructions.configTransactionAccountsClose({ multisigPda: ms, transactionIndex: 1n, rentCollector: vault }),
  ]);

  const rpc = makeLocalRpc(svm);
  const rigStart = svm.getAccount(rig.publicKey).lamports;
  const vaultStart = svm.getAccount(vault).lamports;

  // (a) Inner SOL transfer simulated as the vault PDA at top level with sigVerify:false.
  const recipientA = PublicKey.unique();
  const caseA = buildCaseA({
    vault,
    feePayer: rig.publicKey,
    recipient: recipientA,
    amount: TRANSFER_LAMPORTS,
    blockhash: svm.latestBlockhash(),
  });
  const readA = (await rpc.readVerified([vault.toBase58(), recipientA.toBase58()])).read;
  const checkA = await simulateInnerAsVault(rpc, {
    vault: vault.toBase58(),
    feePayer: rig.publicKey.toBase58(),
    message: caseA.storedMessage,
    actions: [caseA.action],
    read: readA,
  });
  assert.equal(checkA.verdict, 'confirmed', checkA.error);
  assert.equal(checkA.scope, 'innerAsVault');
  const diffA = formatDiffCheck({
    beforeVault: checkA.diffs[0].before,
    afterVault: checkA.diffs[0].after,
    beforeDest: checkA.diffs[1].before,
    afterDest: checkA.diffs[1].after,
    amount: TRANSFER_LAMPORTS,
  });
  assert.equal(diffA.exactMatch, true);

  // (b) Program ID in a lookup table: raw unhoisted fails, hoisted envelope succeeds.
  const altAddresses = Array.from({ length: 72 }, () => PublicKey.unique());
  altAddresses[ALT_SYSTEM_PROGRAM_INDEX] = SystemProgram.programId;
  const altKey = PublicKey.unique();
  const lookupTable = writeLookupTable(svm, altKey, altAddresses);
  const caseB = buildCaseB({
    vault,
    feePayer: rig.publicKey,
    lookupTable,
    amount: TRANSFER_LAMPORTS,
    blockhash: svm.latestBlockhash(),
  });
  assert.equal(caseB.hoistedLookupTableCount, 1);
  const readB = (await rpc.readVerified([altKey.toBase58(), vault.toBase58(), caseB.recipient])).read;
  const checkB = await simulateInnerAsVault(rpc, {
    vault: vault.toBase58(),
    feePayer: rig.publicKey.toBase58(),
    message: caseB.storedMessage,
    lookupTables: [lookupTable],
    actions: [caseB.action],
    read: readB,
  });
  assert.equal(checkB.verdict, 'confirmed', checkB.error);
  assert.equal(checkB.diffs[1].after, TRANSFER_LAMPORTS.toString());

  // (c) Step 1: enable time lock + set rentCollector=rig in one tx.
  sendSvm(svm, rig, [
    squads.instructions.configTransactionCreate({
      multisigPda: ms,
      transactionIndex: 2n,
      creator: rig.publicKey,
      actions: [
        { __kind: 'SetRentCollector', newRentCollector: rig.publicKey },
        { __kind: 'SetTimeLock', newTimeLock: TIMELOCK_SECONDS },
      ],
    }),
    squads.instructions.proposalCreate({ multisigPda: ms, transactionIndex: 2n, creator: rig.publicKey }),
    squads.instructions.proposalApprove({ multisigPda: ms, transactionIndex: 2n, member: rig.publicKey }),
    squads.instructions.configTransactionExecute({ multisigPda: ms, transactionIndex: 2n, member: rig.publicKey }),
    squads.instructions.configTransactionAccountsClose({ multisigPda: ms, transactionIndex: 2n, rentCollector: rig.publicKey }),
  ]);

  // (c) Step 2: create + propose + approve VaultTransaction on R1.
  const recipientC = PublicKey.unique();
  const innerC = new TransactionMessage({
    payerKey: vault,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [systemTransferInstruction(vault, recipientC, TRANSFER_LAMPORTS)],
  });
  sendSvm(svm, rig, [
    squads.instructions.vaultTransactionCreate({
      multisigPda: ms,
      transactionIndex: 3n,
      creator: rig.publicKey,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: innerC,
    }),
    squads.instructions.proposalCreate({ multisigPda: ms, transactionIndex: 3n, creator: rig.publicKey }),
    squads.instructions.proposalApprove({ multisigPda: ms, transactionIndex: 3n, member: rig.publicKey }),
  ]);

  const txPda = squads.getTransactionPda({ multisigPda: ms, index: 3n })[0];
  const propPda = squads.getProposalPda({ multisigPda: ms, transactionIndex: 3n })[0];
  const verifiedAccounts = {};
  for (const k of [ms, txPda, propPda]) {
    const a = svm.getAccount(k);
    verifiedAccounts[k.toBase58()] = {
      owner: a.owner.toBase58(),
      lamports: a.lamports.toString(),
      executable: a.executable,
      data: a.data.toString('base64'),
    };
  }
  const execBuilt = await buildVerifiedExecuteTransaction({
    multisigPda: ms,
    transactionIndex: 3n,
    member: rig.publicKey,
    verifiedAccounts,
    blockhash: svm.latestBlockhash(),
  });
  const actionC = {
    kind: 'transfer',
    asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 },
    from: vault.toBase58(),
    to: recipientC.toBase58(),
    amount: '0.001',
  };
  const readC = (await rpc.readVerified([ms.toBase58(), txPda.toBase58(), propPda.toBase58()])).read;
  const beforeCheck = await simulateExecute(rpc, {
    transaction: execBuilt.preparedTx,
    actions: [actionC],
    read: readC,
  });
  assert.equal(beforeCheck.verdict, 'unconfirmed');
  assert.equal(beforeCheck.reason, 'locked');

  advance(svm, { secs: BigInt(TIMELOCK_SECONDS) });
  const readCAfter = (await rpc.readVerified([ms.toBase58(), txPda.toBase58(), propPda.toBase58()])).read;
  const afterCheck = await simulateExecute(rpc, {
    transaction: execBuilt.preparedTx,
    actions: [actionC],
    read: readCAfter,
  });
  assert.equal(afterCheck.verdict, 'confirmed', afterCheck.error);
  assert.equal(afterCheck.diffs[1].after, TRANSFER_LAMPORTS.toString());

  // (c) Step 3: cancel + close locked VaultTransaction (rent returns to rig).
  sendSvm(svm, rig, [
    squads.instructions.proposalCancelV2({ multisigPda: ms, transactionIndex: 3n, member: rig.publicKey }),
    squads.instructions.vaultTransactionAccountsClose({ multisigPda: ms, transactionIndex: 3n, rentCollector: rig.publicKey }),
  ]);

  // (c) Step 4: restore timeLock=0.
  sendSvm(svm, rig, [
    squads.instructions.configTransactionCreate({
      multisigPda: ms,
      transactionIndex: 4n,
      creator: rig.publicKey,
      actions: [{ __kind: 'SetTimeLock', newTimeLock: 0 }],
    }),
    squads.instructions.proposalCreate({ multisigPda: ms, transactionIndex: 4n, creator: rig.publicKey }),
    squads.instructions.proposalApprove({ multisigPda: ms, transactionIndex: 4n, member: rig.publicKey }),
  ]);
  advance(svm, { secs: BigInt(TIMELOCK_SECONDS) });
  sendSvm(svm, rig, [
    squads.instructions.configTransactionExecute({ multisigPda: ms, transactionIndex: 4n, member: rig.publicKey }),
    squads.instructions.configTransactionAccountsClose({ multisigPda: ms, transactionIndex: 4n, rentCollector: rig.publicKey }),
  ]);

  // (c) Step 5: atomic restore rentCollector = vault with 0 net vault delta.
  const exactRent =
    svm.minimumBalanceForRentExemption(BigInt(CONFIG_SET_RENT_COLLECTOR_BYTES)) +
    svm.minimumBalanceForRentExemption(BigInt(PROPOSAL_SINGLE_MEMBER_BYTES));
  sendSvm(
    svm,
    rig,
    buildAtomicRestoreRentCollectorIxs({
      multisigPda: ms,
      vault,
      rig: rig.publicKey,
      vaultTxIndex: 5n,
      configTxIndex: 6n,
      exactConfigRentLamports: exactRent,
    }),
  );

  const msFinal = squads.accounts.Multisig.deserialize(Buffer.from(svm.getAccount(ms).data))[0];
  assert.equal(msFinal.timeLock, 0);
  assert.equal(msFinal.rentCollector.toBase58(), vault.toBase58());
  assert.equal(svm.getAccount(vault).lamports, vaultStart, 'Vault balance must be unchanged');
  assert.equal(rigStart - svm.getAccount(rig.publicKey).lamports, 30_000n, 'Net rig cost is 6 base fees only');
  for (let i = 2n; i <= 6n; i++) {
    assert.equal(svm.getAccount(squads.getTransactionPda({ multisigPda: ms, index: i })[0]), null);
    assert.equal(svm.getAccount(squads.getProposalPda({ multisigPda: ms, transactionIndex: i })[0]), null);
  }
});
