import { createHash } from 'node:crypto';
import { AddressLookupTableAccount, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import { accounts, instructions } from '@sqds/multisig';
import type { AccountInfo, Ix, PreparedTx, Rpc, VerifiedRead } from '@opensquadron/contracts';
import { shimConnection } from '@opensquadron/testkit';
import type { Svm, TestMultisig } from '@opensquadron/testkit';
import type { Connection } from '@solana/web3.js';

export function rpcWith(overrides: Partial<Rpc> = {}): Rpc {
  const unavailable = async (): Promise<never> => { throw new Error('Unexpected RPC operation'); };
  return { endpoint: 'local://primary', getAccount: unavailable, getAccounts: unavailable, getProgramAccounts: unavailable,
    readVerified: unavailable, getLatestBlockhash: unavailable, simulate: unavailable, send: unavailable, getSignatureStatuses: unavailable, ...overrides };
}

export function readEvidence(addresses: string[], slot = 1): VerifiedRead {
  return { match: true, endpoints: ['local://primary', 'local://secondary'], accounts: addresses.map(address => ({ address, dataHash: '0'.repeat(64), slot })) };
}

/** Both reads are local test instrumentation. This adapter has no network transport or send method. */
export function localRpc(svm: Svm): Rpc {
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable,
      dataB64: a.data.toString('base64'), slot: Number(svm.getClock().slot) } : null;
  };
  return rpcWith({
    getAccount: async address => account(address),
    getAccounts: async addresses => addresses.map(account),
    readVerified: async addresses => {
      // As packages/solana does, a verified read of no accounts is refused rather than vacuously matched.
      if (addresses.length === 0) throw new Error('Verification requires accounts');
      const values = addresses.map(account), read = readEvidence(addresses, Number(svm.getClock().slot));
      read.accounts.forEach((r, i) => { r.dataHash = createHash('sha256').update(Buffer.from(values[i]?.dataB64 ?? '', 'base64')).digest('hex'); });
      return { accounts: values, read };
    },
    getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 9999, slot: Number(svm.getClock().slot) }),
    simulate: async (base64, options) => {
      if (options.sigVerify || !options.replaceRecentBlockhash) throw new Error('Unexpected simulation options');
      const tx = VersionedTransaction.deserialize(Buffer.from(base64, 'base64'));
      tx.message.recentBlockhash = svm.latestBlockhash();
      const verify = svm.inner.getSigverify();
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(tx.serialize());
        const meta = result.meta(), logs = meta.logs();
        const slot = Number(svm.getClock().slot);
        if ('err' in result) return { err: String(result.err()), logs, slot, unitsConsumed: Number(meta.computeUnitsConsumed()) };
        const post = new Map(result.postAccounts().map(row => {
          const a = row.account(), address = new PublicKey(row.address).toBase58();
          const value: AccountInfo | null = a.lamports() === 0n ? null : { address, owner: new PublicKey(a.owner()).toBase58(), lamports: a.lamports().toString(),
            executable: a.executable(), dataB64: Buffer.from(a.data()).toString('base64'), slot };
          return [address, value] as const;
        }));
        return { err: null, logs, slot, unitsConsumed: Number(meta.computeUnitsConsumed()),
          accounts: options.accounts?.map(address => post.has(address) ? post.get(address)! : account(address)) };
      } finally { svm.inner.setSigverify(verify); }
    },
  });
}

export const ix = (i: TransactionInstruction): Ix => ({ programId: i.programId.toBase58(), keys: i.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })), dataB64: i.data.toString('base64') });

export function stored(svm: Svm, transaction: PublicKey) {
  return accounts.VaultTransaction.fromAccountInfo({ ...svm.getAccount(transaction)!, lamports: 0 })[0].message;
}

export async function preparedExecute(svm: Svm, squad: TestMultisig): Promise<PreparedTx> {
  const { instruction } = await instructions.vaultTransactionExecute({ connection: shimConnection(svm) as Connection,
    multisigPda: squad.multisigPda, transactionIndex: squad.index, member: squad.member.publicKey });
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: squad.member.publicKey,
    recentBlockhash: svm.latestBlockhash(), instructions: [instruction] }).compileToV0Message());
  return { txB64: Buffer.from(tx.serialize()).toString('base64'), purpose: 'proposal.execute', multisig: squad.multisigPda.toBase58(),
    transactionIndex: squad.index.toString(), feePayer: squad.member.publicKey.toBase58(), requiredSigners: [squad.member.publicKey.toBase58()],
    squadsInstructions: ['vault_transaction_execute'], preludePrograms: [], computeUnitLimit: 400000, lastValidBlockHeight: 9999 };
}

export function table(addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({ key: PublicKey.unique(), state: { deactivationSlot: 18446744073709551615n,
    lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });
}
