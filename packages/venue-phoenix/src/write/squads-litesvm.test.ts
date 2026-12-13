/**
 * Real Squads v4 LiteSVM storage, txcheck verification, on-chain compact message readback,
 * Phoenix decoding, and 2-of-2 approval round-trip tests for Phoenix open, close, and return plans.
 *
 * Honesty note: Phoenix Eternal (`PhoeNiXZ...` / `Etrnl...`) and Ember `.so` binaries are not
 * bundled in `@opensquadron/testkit`, so this suite executes the real Squads v4 BPF program
 * (`vault_transaction_create`, `proposal_create`, `proposal_approve`) on LiteSVM and verifies
 * Phoenix instruction serialization/deserialization + txcheck + decoder invariants without
 * invoking Phoenix BPF execution.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { AccountInfo, BuildEnv, InnerPlan, Ix, PreparedTx, Rpc, SignAction, SignIntent } from '@opensquadron/contracts';
import { DecodedActionSchema, InnerPlanSchema, PreparedTxSchema } from '@opensquadron/contracts';
import { createSquadsWriteBuilders } from '@opensquadron/squads';
import { decodeTransactionAccount, verifyPrepared } from '@opensquadron/txcheck';
import { advance, makeSvm, setupMultisig, SQUADS } from '@opensquadron/testkit';
import type { Svm } from '@opensquadron/testkit';
import { buildPhoenixReturn } from './builders.ts';
import { createPhoenixVenue, decodePhoenixInstructions, phoenixTraderAddress } from './index.ts';
import { makeChainCtx, makeTraderAccount } from './testing.ts';

function localRpc(svm: Svm): Rpc {
  const account = (address: string): AccountInfo | null => {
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
  const unavailable = async (): Promise<never> => {
    throw new Error('No unverified reads or network submission allowed');
  };
  return {
    endpoint: 'local:first',
    getAccount: unavailable,
    getAccounts: unavailable,
    getProgramAccounts: unavailable,
    send: unavailable,
    getSignatureStatuses: unavailable,
    readVerified: async addresses => {
      const first = addresses.map(account);
      return {
        accounts: first,
        read: {
          match: true,
          endpoints: ['local:first', 'local:second'],
          accounts: first.flatMap(a =>
            a
              ? [{
                  address: a.address,
                  slot: a.slot,
                  dataHash: createHash('sha256').update(Buffer.from([1])).update(Buffer.from(a.dataB64, 'base64')).digest('hex'),
                }]
              : [],
          ),
        },
      };
    },
    getLatestBlockhash: async () => ({
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: 999_999_999,
      slot: Number(svm.getClock().slot),
    }),
    simulate: async txB64 => {
      svm.inner.setSigverify(false);
      try {
        const res = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, 'base64'));
        const meta = res.meta();
        return {
          err: 'err' in res ? res.toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          slot: Number(svm.getClock().slot),
        };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
  };
}

function submit(svm: Svm, tx: PreparedTx, signers: Keypair[]) {
  const wire = VersionedTransaction.deserialize(Buffer.from(tx.txB64, 'base64'));
  wire.message.recentBlockhash = svm.latestBlockhash();
  wire.sign(signers);
  const res = svm.sendTransaction(wire);
  if ('err' in res) {
    assert.fail(`${tx.squadsInstructions.join(',')}: ${res.toString()}\n${res.meta().logs().join('\n')}`);
  }
  advance(svm);
  return res;
}

function vaultMessageBytes(vault: PublicKey, plan: InnerPlan): Uint8Array {
  const instructions = plan.instructions.map(
    ix =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map(k => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
        data: Buffer.from(ix.dataB64, 'base64'),
      }),
  );
  const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions });
  return Uint8Array.from(
    squads.utils.transactionMessageToMultisigTransactionMessageBytes({
      message,
      addressLookupTableAccounts: [],
      vaultPda: vault,
    }),
  );
}

function shown(action: SignAction, multisig: string, index: string, payload: Uint8Array): SignIntent {
  return {
    action,
    multisig,
    vaultIndex: 0,
    transactionIndex: index,
    payloadHash: createHash('sha256').update(payload).digest('hex'),
  };
}

test('LiteSVM Squads v4 stores, verifies via txcheck, decodes from on-chain bytes, and 2-of-2 approves Phoenix open, close, and return plans (BPF execution requires Phoenix .so)', async () => {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const voter1 = Keypair.generate();
  const voter2 = Keypair.generate();
  const squad = setupMultisig(svm, {
    member: voter1,
    threshold: 2,
    timeLock: 0,
    members: [voter1, voter2].map(k => ({ key: k.publicKey, permissions: squads.types.Permissions.all() })),
  });
  svm.airdrop(voter2.publicKey, 500_000_000n);

  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  const builders = createSquadsWriteBuilders(localRpc(svm));
  const venue = createPhoenixVenue();

  const makeEnv = (index: bigint): BuildEnv => ({
    multisig,
    vault,
    vaultIndex: 0,
    transactionIndex: index.toString(),
    transactionPda: squads.getTransactionPda({ multisigPda: squad.multisigPda, index })[0].toBase58(),
    ephemeralSigners: [],
    timeLockSec: 0,
  });

  const fundedCtx = makeChainCtx({ vault });
  const shortfallCtx = makeChainCtx({
    vault,
    trader: makeTraderAccount({ address: traderPda, authority: vault, collateralQuoteLots: 0n }),
  });
  const flatReturnCtx = makeChainCtx({
    vault,
    trader: makeTraderAccount({ address: traderPda, authority: vault, collateralQuoteLots: 4_998_495n }),
  });
  const flatReturnNoAtaCtx = makeChainCtx({
    vault,
    vaultPhx: null,
    trader: makeTraderAccount({ address: traderPda, authority: vault, collateralQuoteLots: 4_998_495n }),
  });

  const quote = await venue.quote(fundedCtx, {
    symbol: 'SOL',
    side: 'short',
    notionalUsd: '0.65',
    collateralUsd: '5',
    maxSlippageBps: 300,
  });
  const posList = await venue.positions(fundedCtx, vault);
  assert.equal(posList.length, 1);

  const scenarios: readonly { label: string; plan: InnerPlan; expectedKinds: readonly string[] }[] = [
    {
      label: 'open-funded',
      plan: await venue.buildOpen(fundedCtx, quote, makeEnv(1n)),
      expectedKinds: ['perp.open'],
    },
    {
      label: 'open-shortfall-with-deposit',
      plan: await venue.buildOpen(shortfallCtx, quote, makeEnv(2n)),
      expectedKinds: ['token.account.create', 'perp.collateral', 'perp.open'],
    },
    {
      label: 'close',
      plan: await venue.buildClose(fundedCtx, posList[0]!, '1', 300, makeEnv(3n)),
      expectedKinds: ['perp.close'],
    },
    {
      label: 'return',
      plan: (await buildPhoenixReturn(flatReturnCtx, makeEnv(4n))).plan,
      expectedKinds: ['perp.collateral'],
    },
    {
      label: 'return-create-phx-ata',
      plan: (await buildPhoenixReturn(flatReturnNoAtaCtx, makeEnv(5n))).plan,
      expectedKinds: ['token.account.create', 'perp.collateral'],
    },
  ];

  for (const [i, scenario] of scenarios.entries()) {
    const index = String(i + 1);
    InnerPlanSchema.parse(scenario.plan);

    const [createTx] = await builders.createProposal({
      multisig,
      creator: voter1.publicKey.toBase58(),
      alsoApprove: false,
      plan: scenario.plan,
    });
    assert.ok(createTx, scenario.label);
    assert.equal(createTx.transactionIndex, index, scenario.label);
    PreparedTxSchema.parse(createTx);

    const payload = vaultMessageBytes(squad.vaultPda, scenario.plan);
    const checkCreate = verifyPrepared(
      createTx,
      voter1.publicKey.toBase58(),
      shown('vault.create', multisig, index, payload),
      { vaultMessage: payload },
    );
    assert.equal(checkCreate.ok, true, `${scenario.label}: ${checkCreate.ok ? '' : checkCreate.refusal.code}`);
    submit(svm, createTx, [voter1]);

    // Read raw on-chain VaultTransaction stored by Squads v4 and decode through decodePhoenixInstructions.
    const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: BigInt(index) });
    const rawTxAccount = Uint8Array.from(svm.getAccount(txPda)!.data);
    const stored = decodeTransactionAccount(rawTxAccount);
    assert.equal(stored.kind, 'vault', scenario.label);
    assert.equal(stored.message.instructions.length, scenario.plan.instructions.length, scenario.label);

    const { accountKeys, numSigners, numWritableSigners, numWritableNonSigners } = stored.message;
    const storedIxs: Ix[] = stored.message.instructions.map(ix => ({
      programId: accountKeys[ix.programIdIndex]!,
      keys: ix.accountIndexes.map(idx => ({
        pubkey: accountKeys[idx]!,
        isSigner: idx < numSigners,
        isWritable: idx < numSigners ? idx < numWritableSigners : idx < numSigners + numWritableNonSigners,
      })),
      dataB64: Buffer.from(ix.data).toString('base64'),
    }));

    const decoded = decodePhoenixInstructions(storedIxs);
    assert.deepEqual(decoded.flags, [], `${scenario.label}: expected zero risk flags after Squads v4 storage`);
    assert.deepEqual(decoded.actions.map(a => a.kind), [...scenario.expectedKinds], `${scenario.label}: action kinds`);
    for (const action of decoded.actions) DecodedActionSchema.parse(action);

    // 2-of-2 approval verified through txcheck on the real on-chain VaultTransaction account.
    const [proposalPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(index) });
    for (const [voteIdx, voter] of [voter1, voter2].entries()) {
      const voteTx = await builders.vote({
        multisig,
        index,
        member: voter.publicKey.toBase58(),
        vote: 'approve',
      });
      PreparedTxSchema.parse(voteTx);
      const checkVote = verifyPrepared(
        voteTx,
        voter.publicKey.toBase58(),
        shown('approve', multisig, index, payload),
        { transactionAccount: rawTxAccount },
      );
      assert.equal(checkVote.ok, true, `${scenario.label} vote ${voteIdx + 1}: ${checkVote.ok ? '' : checkVote.refusal.code}`);
      submit(svm, voteTx, [voter]);
      const proposal = squads.accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0];
      assert.equal(proposal.status.__kind, voteIdx === 0 ? 'Active' : 'Approved', scenario.label);
      assert.equal(proposal.approved.length, voteIdx + 1, scenario.label);
    }
  }
});
