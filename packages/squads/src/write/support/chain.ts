/** Test-only local RPC and wallet; never imported by the package entry point. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PublicKey, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import type { Keypair } from '@solana/web3.js';
import type { AccountInfo, InnerPlan, Ix, PreparedTx, Rpc } from '@opensquadron/contracts';
import { advance, systemTransferData } from '@opensquadron/testkit';
import type { Svm } from '@opensquadron/testkit';

export function ix(instruction: TransactionInstruction): Ix {
  return { programId: instruction.programId.toBase58(), dataB64: instruction.data.toString('base64'),
    keys: instruction.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })) };
}

export function transfer(from: PublicKey, to: PublicKey, amount = 1_000_000n): TransactionInstruction {
  return new TransactionInstruction({ programId: PublicKey.default, data: systemTransferData(amount), keys: [
    { pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true },
  ] });
}

export function plan(...instructions: TransactionInstruction[]): InnerPlan {
  return { vaultIndex: 0, instructions: instructions.map(ix), lookupTables: [], ephemeralSigners: 0, actions: [] };
}

export function localRpc(svm: Svm): Rpc & { beforeSimulation?: () => void; simulations: number } {
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable,
      dataB64: a.data.toString('base64'), slot: Number(svm.getClock().slot) } : null;
  };
  const unavailable = async (): Promise<never> => { throw new Error('No unverified reads or network submission allowed'); };
  return {
    endpoint: 'local:first', simulations: 0,
    getAccount: unavailable, getAccounts: unavailable, getProgramAccounts: unavailable,
    send: unavailable, getSignatureStatuses: unavailable,
    readVerified: async addresses => {
      // Two deterministic local readers are the offline stand-in for independent RPCs.
      const first = addresses.map(account), second = addresses.map(account);
      assert.deepEqual(first, second);
      return { accounts: first, read: { match: true, endpoints: ['local:first', 'local:second'],
        accounts: first.flatMap(a => a ? [{ address: a.address, slot: a.slot,
          dataHash: createHash('sha256').update(Buffer.from([1])).update(Buffer.from(a.dataB64, 'base64')).digest('hex') }] : []) } };
    },
    getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999,
      slot: Number(svm.getClock().slot) }),
    async simulate(txB64) {
      this.beforeSimulation?.(); this.simulations++;
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, 'base64'));
        const metadata = result.meta();
        return { err: 'err' in result ? result.toString() : null, logs: metadata.logs(),
          unitsConsumed: Number(metadata.computeUnitsConsumed()), slot: Number(svm.getClock().slot) };
      } finally { svm.inner.setSigverify(true); }
    },
  };
}

export function submit(svm: Svm, tx: PreparedTx, signers: Keypair[]) {
  const bytes = Buffer.from(tx.txB64, 'base64');
  assert.ok(bytes.length <= 1232, `packet ${bytes.length}`);
  const transaction = VersionedTransaction.deserialize(bytes);
  // Testkit.advance expires the only stored hash; real RPCs retain a recent-hash queue.
  transaction.message.recentBlockhash = svm.latestBlockhash();
  assert.deepEqual(transaction.message.staticAccountKeys.slice(0, transaction.message.header.numRequiredSignatures)
    .map(k => k.toBase58()), tx.requiredSigners);
  transaction.sign(signers);
  const result = svm.sendTransaction(transaction);
  if ('err' in result) {
    const lines = result.meta().logs();
    const first = lines.findIndex(l => /failed|Error/.test(l));
    assert.fail(`${tx.squadsInstructions.join(',')}: ${result.toString()} ${lines.slice(Math.max(0, first - 2), first + 4).join('\n')}`);
  }
  assert.ok(Number(result.computeUnitsConsumed()) <= tx.computeUnitLimit);
  advance(svm);
  return result;
}
