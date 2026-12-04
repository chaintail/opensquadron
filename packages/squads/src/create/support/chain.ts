/** Test-only contract RPC over the in-process chain. No endpoint or send method can reach a network. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import type { AccountInfo, CreateSquadronArgs, Rpc } from '@opensquadron/contracts';
import { makeSvm, SQUADS } from '@opensquadron/testkit';
import { createSquadsCreateBuilders, SQUADRON_CREATE_DEFAULTS } from '@opensquadron/squads';

export function fixture() {
  const svm = makeSvm({ programs: [SQUADS.program] });
  const wallet = Keypair.generate();
  svm.airdrop(wallet.publicKey, 5_000_000_000n);
  const args: CreateSquadronArgs = { ...SQUADRON_CREATE_DEFAULTS, creator: wallet.publicKey.toBase58(), threshold: 1,
    members: [{ key: wallet.publicKey.toBase58(), initiate: true, vote: true, execute: true, kind: 'human' }] };
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable,
      dataB64: a.data.toString('base64'), slot: Number(svm.getClock().slot) } : null;
  };
  const reads: string[][] = [];
  const unavailable = async (): Promise<never> => { throw new Error('No unverified read, simulation or network submission is allowed'); };
  const rpc: Rpc = {
    endpoint: 'local:first', getAccount: unavailable, getAccounts: unavailable, getProgramAccounts: unavailable,
    send: unavailable, getSignatureStatuses: unavailable, simulate: unavailable,
    readVerified: async addresses => {
      reads.push([...addresses]);
      const first = addresses.map(account), second = addresses.map(account);
      assert.deepEqual(first, second);
      return { accounts: first, read: { match: true, endpoints: ['local:first', 'local:second'],
        accounts: first.flatMap(a => a ? [{ address: a.address, slot: a.slot,
          dataHash: createHash('sha256').update(Buffer.from(a.dataB64, 'base64')).digest('hex') }] : []) } };
    },
    getLatestBlockhash: async options => {
      const slot = Number(svm.getClock().slot);
      assert.ok(options?.minContextSlot !== undefined && options.minContextSlot <= slot);
      return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999, slot };
    },
  };
  const setFee = (fee: bigint, treasury = Keypair.generate().publicKey) => {
    const config = svm.getAccount(SQUADS.programConfig)!;
    const data = Buffer.from(config.data);
    data.writeBigUInt64LE(fee, 40);
    treasury.toBuffer().copy(data, 48);
    svm.setAccount(SQUADS.programConfig, { ...config, data });
    if (!svm.getAccount(treasury)) svm.airdrop(treasury, 1_000_000_000n);
    return treasury;
  };
  setFee(0n);
  return { svm, wallet, args, rpc, reads, account, setFee, builders: createSquadsCreateBuilders(rpc) };
}
