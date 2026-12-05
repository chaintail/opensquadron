import { createHash } from 'node:crypto';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { AccountInfo, BuildEnv, Ctx, InnerPlan, Ix, PerpPosition, PerpQuote, Rpc } from '@opensquadron/contracts';
import { fundVaultUsdc, loadSnapshot, makeSvm, nextTxPda, setupMultisig } from '@opensquadron/testkit';
import type { Svm, TestMultisig } from '@opensquadron/testkit';
import { CORE, MARKETS, decimal } from './wire.ts';

export const toSdk = (i: Ix) => new TransactionInstruction({ programId: new PublicKey(i.programId), keys: i.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })), data: Buffer.from(i.dataB64, 'base64') });
export const instructions = (p: InnerPlan) => p.instructions.map(toSdk);
export function environment(squad: TestMultisig): BuildEnv {
  const next = nextTxPda(squad);
  return { multisig: squad.multisigPda.toBase58(), vault: squad.vaultPda.toBase58(), vaultIndex: 0,
    transactionIndex: next.idx.toString(), transactionPda: next.transactionPda.toBase58(), ephemeralSigners: [next.ephemeral(0).toBase58()], timeLockSec: 0 };
}
export function localRpc(svm: Svm, known: Set<string>) {
  const read = async (address: string): Promise<AccountInfo | null> => {
    const a = svm.getAccount(new PublicKey(address));
    return a ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, dataB64: a.data.toString('base64'), slot: Number(svm.getClock().slot) } : null;
  };
  const rpc: Rpc = {
    endpoint: 'local://svm', getAccount: read, getAccounts: addresses => Promise.all(addresses.map(read)),
    readVerified: async addresses => {
      if (!addresses.length) throw new Error('Verification requires accounts');
      const accounts = await Promise.all(addresses.map(read));
      return { accounts, read: { endpoints: ['local://left', 'local://right'], match: true, accounts: accounts.flatMap(a => a ? [{ address: a.address, slot: a.slot, dataHash: createHash('sha256').update(Buffer.from(a.dataB64, 'base64')).digest('hex') }] : []) } };
    },
    getProgramAccounts: async (_program, filters) => {
      const owner = filters.flatMap(f => 'memcmp' in f && f.memcmp.offset === 56 ? [f.memcmp.bytesB58] : [])[0];
      const accounts = await Promise.all([...known].map(read));
      return accounts.filter((a): a is AccountInfo => !!a && a.owner === CORE && Buffer.from(a.dataB64, 'base64').length === 976 &&
        (!owner || new PublicKey(Buffer.from(a.dataB64, 'base64').subarray(56, 88)).toBase58() === owner));
    },
    getLatestBlockhash: async () => { throw new Error('Unexpected RPC blockhash'); },
    simulate: async () => { throw new Error('Unexpected RPC simulation'); },
    send: async () => { throw new Error('Network transactions forbidden'); },
    getSignatureStatuses: async () => [],
  };
  return rpc;
}
export function rig() {
  const snapshot = loadSnapshot('percolator'), svm = makeSvm({ snapshot: 'percolator' });
  const squad = setupMultisig(svm), ata = fundVaultUsdc(svm, squad, 5_000_000n);
  const known = new Set(Object.keys(snapshot.accounts));
  const c: Ctx = { rpc: localRpc(svm, known), now: snapshot.blockTime * 1000 };
  const remember = (p: InnerPlan) => { for (const a of p.actions) if (a.kind === 'perp.account' && a.op === 'create') known.add(a.account); };
  return { svm, squad, ata, c, known, remember };
}
export function quote(svm: Svm, collateralUsd = '3', side: 'long' | 'short' = 'short'): PerpQuote {
  const mark = svm.getAccount(new PublicKey(MARKETS.BTC.address))!.data.readBigUInt64LE(112);
  return { venue: 'percolator', request: { symbol: 'BTC', side, notionalUsd: '5', collateralUsd, maxSlippageBps: 200 },
    sizeBase: '0.0001', expectedPrice: decimal(mark), limitPrice: decimal((mark * (side === 'short' ? 98n : 102n) + (side === 'short' ? 99n : 0n)) / 100n),
    feeUsd: '0.001', carryAprPct: '0', liquidationPrice: '0', warnings: [], observedAt: 0 };
}
export function position(svm: Svm, account: string, owner: string, side: 'short' | 'long' = 'short'): PerpPosition {
  return { venue: 'percolator', symbol: 'BTC', side, account, owner, sizeBase: '0.0001', notionalUsd: '5',
    entryPrice: '50000', markPrice: decimal(svm.getAccount(new PublicKey(MARKETS.BTC.address))!.data.readBigUInt64LE(112)),
    collateralUsd: '3', unrealizedPnlUsd: '0', liquidationPrice: '0', leverage: '1', health: '1' };
}
