import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { AccountInfo, ConfigAction, PreparedTx, Rpc } from '@opensquadron/contracts';
import { createSquadsConfigBuilders } from '@opensquadron/squads';
import { advance, makeSvm, setupMultisig } from '@opensquadron/testkit';

/** Every RPC method is local; both enumeration readers see the same frozen SVM state. */
export function chain() {
  const svm = makeSvm();
  const owner = Keypair.generate(), departing = Keypair.generate();
  const squad = setupMultisig(svm, { member: owner, members: [owner, departing].map(key => ({
    key: key.publicKey, permissions: squads.types.Permissions.all(),
  })) });
  const multisig = squad.multisigPda.toBase58(), creator = owner.publicKey.toBase58();
  const knownLimits = new Set<string>();
  const account = (address: string): AccountInfo | null => {
    const stored = svm.getAccount(new PublicKey(address));
    return stored ? { address, owner: stored.owner.toBase58(), dataB64: stored.data.toString('base64'),
      executable: stored.executable, lamports: stored.lamports.toString(), slot: Number(svm.getClock().slot) } : null;
  };
  const forbidden = async (): Promise<never> => { throw new Error('Network access is forbidden in QA-09c'); };
  const rpc: Rpc = {
    endpoint: 'local:first', getAccount: async address => account(address), getAccounts: forbidden,
    getSignatureStatuses: forbidden, send: forbidden,
    getProgramAccounts: async (programId, _filters, options) => {
      assert.equal(programId, squads.PROGRAM_ID.toBase58());
      assert.ok(options?.minContextSlot !== undefined);
      return [...knownLimits].flatMap(address => account(address) ?? []);
    },
    readVerified: async addresses => {
      const first = addresses.map(account), second = addresses.map(account);
      assert.deepEqual(first, second);
      return { accounts: first, read: { match: true, endpoints: ['local:first', 'local:second'],
        accounts: first.flatMap(a => a ? [{ address: a.address, slot: a.slot,
          dataHash: createHash('sha256').update(Buffer.from([1])).update(Buffer.from(a.dataB64, 'base64')).digest('hex') }] : []) } };
    },
    getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999999999,
      slot: Number(svm.getClock().slot) }),
    simulate: async txB64 => {
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, 'base64'));
        const meta = result.meta();
        return { err: 'err' in result ? result.toString() : null, logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()), slot: Number(svm.getClock().slot) };
      } finally { svm.inner.setSigverify(true); }
    },
  };
  const builders = createSquadsConfigBuilders(rpc, [rpc, { ...rpc, endpoint: 'local:second' }]);
  function submit(prepared: PreparedTx) {
    const tx = VersionedTransaction.deserialize(Buffer.from(prepared.txB64, 'base64'));
    tx.sign([owner]);
    const result = svm.sendTransaction(tx);
    assert.ok(!('err' in result), `Local Squads execution: ${result.toString()}`);
    advance(svm);
  }
  async function create(actions: ConfigAction[]) {
    const prepared = await builders.createConfigProposal({ multisig, creator, actions, alsoApprove: true });
    submit(prepared);
    assert.ok(prepared.transactionIndex);
    return prepared.transactionIndex;
  }
  async function execute(index: string) {
    submit(await builders.execute({ multisig, member: creator, index }));
  }
  function allowance(members: string[]) {
    const createKey = Keypair.generate().publicKey;
    const address = squads.getSpendingLimitPda({ multisigPda: squad.multisigPda, createKey })[0].toBase58();
    knownLimits.add(address);
    const action: ConfigAction = { op: 'addSpendingLimit', createKey: createKey.toBase58(), vaultIndex: 0,
      mint: 'SOL', amount: '100000000', period: 'day', members, destinations: [creator] };
    return { address, action };
  }
  return { svm, squad, owner, departing, creator, builders, multisig, rpc, create, execute, allowance, account };
}
