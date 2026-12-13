/** Synthetic read source for hosted drafts and the paired web provider. No send path. */
import assert from 'node:assert/strict';
import { PublicKey, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import * as sqds from '@sqds/multisig';
import { SQUADS, TOKEN, USDC, makeSvm } from '@opensquadron/testkit';
import snapshot from '@opensquadron/contracts/fixtures/core/snapshot.json' with { type: 'json' };

const createKey = new PublicKey(snapshot.createKey);
const [squad, bump] = sqds.getMultisigPda({ createKey });
export const multisig = squad.toBase58();
const [vaultKey] = sqds.getVaultPda({ multisigPda: squad, index: 0 });
export const vault = vaultKey.toBase58();
export const recipient = new PublicKey(Buffer.from('58' + '66'.repeat(31), 'hex')).toBase58();
export const buyMint = USDC.toBase58();
export const transfer = Object.freeze({ multisig, vaultIndex: 0, mint: 'SOL', to: recipient, amount: '0.125000001', memo: 'Café 🪴 invoice 701' });
export const swap = Object.freeze({ multisig, vaultIndex: 0, sellMint: 'SOL', buyMint, sellAmount: '0.25', maxSlippageBps: 45 });
const sent = 125_000_001n;
const balance = 3_000_000_000n;
const slot = 425_000_000;
const wrap = value => ({ context: { slot }, value });
const wire = a => a && ({
  data: [a.data.toString('base64'), 'base64'], owner: a.owner.toBase58(), executable: a.executable,
  lamports: Number(a.lamports), space: a.data.length, rentEpoch: 0,
});
const postAccount = a => ({
  lamports: a.lamports(), owner: new PublicKey(a.owner()), executable: a.executable(), data: Buffer.from(a.data()),
});

export function ledger(wallet, now) {
  const svm = makeSvm({ programs: [SQUADS.program], snapshot: { slot: slot - 1, blockTime: Math.floor(now() / 1000), accounts: {} } });
  const set = (address, lamports, owner = SystemProgram.programId, data = Buffer.alloc(0)) =>
    svm.setAccount(new PublicKey(address), { lamports, data, owner, executable: false });
  const get = address => svm.getAccount(new PublicKey(address));
  set(vault, balance);
  set(wallet, 5_000_000_000n);
  set(recipient, 100_000_000n);
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  set(buyMint, 2_000_000n, TOKEN, mint);
  const reads = new Map();
  const counts = { vault: 0, proposal: 0, sends: 0, draftChecks: 0, quotes: 0 };
  const quoteLimits = [];
  const keys = snapshot.members.map((member, i) => i === 0 ? wallet : member.key);
  let member = true;
  function membership(joined) {
    member = joined;
    const members = keys.map((address, i) => {
      const m = snapshot.members[i];
      return { key: new PublicKey(address), permissions: { mask: Number(m.initiate) + 2 * m.vote + 4 * m.execute } };
    }).slice(joined ? 0 : 1).sort((a, b) => Buffer.compare(a.key.toBuffer(), b.key.toBuffer()));
    const [data] = sqds.accounts.Multisig.fromArgs({ createKey, bump, members,
      configAuthority: PublicKey.default, threshold: snapshot.threshold, timeLock: snapshot.timeLockSec,
      transactionIndex: Number(snapshot.transactionIndex), staleTransactionIndex: Number(snapshot.staleTransactionIndex),
      rentCollector: new PublicKey(snapshot.rentCollector),
    }).serialize();
    set(multisig, 30_000_000n, SQUADS.program, data);
  }
  membership(true);

  // The Read tools still perform holding, slot, token program and precision checks.
  // No public price service, quote service or working submit handler is available.
  const rpc = {
    async getSolBalance(key, options) {
      assert.ok(key === vault && options.minContextSlot <= slot);
      counts.draftChecks++;
      return { value: get(key).lamports.toString(), slot, observedAt: now(), stale: false, source: 'rpc' };
    },
    async readVerified(keys, options) {
      assert.ok(keys.length === 1 && keys[0] === buyMint && options.minContextSlot <= slot);
      const a = get(buyMint);
      return { read: { match: true, endpoints: ['https://primary.invalid', 'https://secondary.invalid'] },
        accounts: [{ address: buyMint, slot, owner: a.owner.toBase58(), dataB64: a.data.toString('base64'), executable: false }] };
    },
  };

  // Inspect actual program outputs, without committing them. Only a simulation with
  // empty signatures is accepted. Verify the exact stored transfer independently.
  function simulate([encoded, options]) {
    const tx = VersionedTransaction.deserialize(Buffer.from(encoded, 'base64'));
    assert.ok(options.encoding === 'base64' && options.sigVerify === false && options.replaceRecentBlockhash === true);
    assert.ok(member && tx.message.staticAccountKeys[0].toBase58() === wallet);
    assert.ok(tx.signatures.length > 0 && tx.signatures.every(bytes => bytes.every(b => b === 0)));
    tx.message.recentBlockhash = svm.latestBlockhash();
    const verify = svm.inner.getSigverify();
    let sim;
    try {
      svm.inner.setSigverify(false);
      const raw = Buffer.from(tx.serialize());
      sim = tx.version === 'legacy' ? svm.inner.simulateLegacyTransaction(raw) : svm.inner.simulateVersionedTransaction(raw);
    } finally { svm.inner.setSigverify(verify); }
    assert.ok(!('err' in sim));
    const post = new Map(sim.postAccounts().map(a => [new PublicKey(a.address).toBase58(), postAccount(a.account())]));
    if (post.has(vault)) {
      assert.equal(post.get(vault).lamports, balance - sent);
      assert.equal(post.get(recipient).lamports, get(recipient).lamports + sent);
      counts.vault++;
    } else {
      const creates = tx.message.compiledInstructions.filter(ix => tx.message.staticAccountKeys[ix.programIdIndex].equals(SQUADS.program));
      assert.equal(creates.length, 2);
      const [{ args, instructionDiscriminator }] = sqds.generated.vaultTransactionCreateStruct.deserialize(Buffer.from(creates[0].data));
      assert.deepEqual([...instructionDiscriminator], sqds.generated.vaultTransactionCreateInstructionDiscriminator);
      assert.deepEqual([...creates[1].data.slice(0, 8)], sqds.generated.proposalCreateInstructionDiscriminator);
      assert.ok(args.memo === transfer.memo && args.vaultIndex === transfer.vaultIndex);
      const index = BigInt(snapshot.transactionIndex) + 1n;
      const [transaction] = sqds.getTransactionPda({ multisigPda: squad, index });
      const [proposal] = sqds.getProposalPda({ multisigPda: squad, transactionIndex: index });
      const [stored] = sqds.accounts.VaultTransaction.deserialize(post.get(transaction.toBase58()).data);
      const [vote] = sqds.accounts.Proposal.deserialize(post.get(proposal.toBase58()).data);
      assert.ok(stored.creator.toBase58() === wallet && stored.multisig.equals(squad) && stored.vaultIndex === 0);
      assert.ok(vote.approved.length === 0 && vote.status.__kind === 'Active');
      assert.equal(stored.message.instructions.length, 1);
      const { programIdIndex, accountIndexes, data } = stored.message.instructions[0];
      const accounts = stored.message.accountKeys;
      assert.ok(accounts[programIdIndex].equals(SystemProgram.programId) && accounts[accountIndexes[0]].equals(vaultKey));
      assert.ok(accountIndexes.length === 2 && accounts[accountIndexes[1]].toBase58() === recipient);
      assert.ok(data.length === 12 && Buffer.from(data).readUInt32LE() === 2 && Buffer.from(data).readBigUInt64LE(4) === sent);
      counts.proposal++;
    }
    const meta = sim.meta();
    return wrap({ err: null, logs: meta.logs(), unitsConsumed: Number(meta.computeUnitsConsumed()),
      accounts: options.accounts?.addresses.map(key => wire(post.get(key) ?? get(key))) });
  }

  function reply(host, { method, params = [] }) {
    if (!reads.has(host)) reads.set(host, new Set());
    const read = key => {
      reads.get(host).add(key);
      return wire(get(key));
    };
    switch (method) {
      case 'getGenesisHash': return '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
      case 'getAccountInfo': return wrap(read(params[0]));
      case 'getMultipleAccounts': return wrap(params[0].map(read));
      case 'getProgramAccounts': return params[1]?.withContext ? wrap([]) : [];
      case 'getTokenAccountsByOwner': return wrap([]);
      case 'getBalance': return wrap(read(params[0])?.lamports ?? 0);
      case 'getLatestBlockhash': return wrap({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: slot + 150 });
      case 'getRecentPrioritizationFees': return [{ slot, prioritizationFee: 0 }];
      case 'getSlot':
      case 'getBlockHeight': return slot;
      case 'simulateTransaction': return simulate(params);
      case 'sendTransaction': counts.sends++; break;
    }
    throw new Error('Unexpected RPC');
  }

  return {
    counts, reads, rpc, reply, membership, slot, quoteLimits,
    get member() { return member; },
    quoteSwap: async ({ maxSlippageBps }) => {
      counts.quotes++;
      quoteLimits.push(maxSlippageBps);
      throw new Error('Offline quote');
    },
    unchanged() {
      assert.ok(get(vault).lamports === balance && get(recipient).lamports === 100_000_000n);
      assert.equal(counts.sends, 0);
      const [state] = sqds.accounts.Multisig.deserialize(get(multisig).data);
      assert.equal(state.transactionIndex.toString(), snapshot.transactionIndex);
    },
  };
}
