import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import anchor from '@coral-xyz/anchor';
const { BN, BorshAccountsCoder, BorshInstructionCoder } = anchor;
import type { Idl } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, BuildEnv, Ctx, PerpPosition, PerpQuote, Rpc } from '@opensquadron/contracts';
import { loadSnapshot } from '@opensquadron/testkit';
import { PROGRAM, POOL, USDC_CUSTODY, CUSTODIES, positionAddress } from './wire.ts';

// Independent oracle: the IDL compressed inside F-07's integrity-checked mainnet snapshot.
const snapshot = loadSnapshot('jupiter');
const idlAccount = snapshot.accounts['38GK1i4cQPAxqrbfKX4RRMNfXpKRn5PgLFHVJeXm1C8Y']!;
const raw = Buffer.from(idlAccount.data, 'base64');
const legacy = JSON.parse(inflateSync(raw.subarray(44, 44 + raw.readUInt32LE(40))).toString()) as {
  instructions: { name: string; accounts: unknown[]; args: unknown[] }[];
  accounts: { name: string; type: unknown }[];
  types: { name: string; type: unknown }[];
};
function modern(value: unknown): unknown {
  if (value === 'publicKey') return 'pubkey';
  if (Array.isArray(value)) return value.map(modern);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, k === 'defined' && typeof v === 'string' ? { name: v } : modern(v)]));
  return value;
}
const disc = (namespace: string, name: string) => [...createHash('sha256').update(`${namespace}:${name}`).digest().subarray(0, 8)];
const idl = {
  address: PROGRAM, metadata: { name: 'perpetuals', version: '1', spec: '0.1.0' },
  instructions: legacy.instructions.map(i => ({ ...modern(i) as object, discriminator: disc('global', i.name.replace(/[A-Z]/g, v => `_${v.toLowerCase()}`)) })),
  accounts: legacy.accounts.map(a => ({ name: a.name, discriminator: disc('account', a.name) })),
  types: modern([...legacy.types, ...legacy.accounts]),
} as unknown as Idl;
export const instructionCoder = new BorshInstructionCoder(idl);
export const accountCoder = new BorshAccountsCoder(idl);
export const NOW = (snapshot.blockTime + 1) * 1000;
export const SLOT = snapshot.slot + 1;
export function chainAccount(address: string, data: Buffer): AccountInfo {
  return { address, owner: PROGRAM, dataB64: data.toString('base64'), executable: false, lamports: '1000000', slot: SLOT };
}
export function context(extra: AccountInfo[] = [], endpoint = `offline:${Math.random()}`): Ctx & { store: Map<string, AccountInfo> } {
  const store = new Map(Object.entries(snapshot.accounts).map(([address, a]) => [address,
    { address, owner: a.owner, dataB64: a.data, lamports: a.lamports, executable: a.executable, slot: SLOT } satisfies AccountInfo]));
  for (const a of extra) store.set(a.address, a);
  const unavailable = async (): Promise<never> => { throw new Error('Unused RPC method: network is forbidden'); };
  const rpc: Rpc = {
    endpoint,
    getAccount: async a => store.get(a) ?? null,
    getAccounts: async addresses => addresses.map(a => store.get(a) ?? null),
    readVerified: async addresses => ({ accounts: addresses.map(a => store.get(a) ?? null), read: {
      accounts: addresses.filter(a => store.has(a)).map(a => ({ address: a, dataHash: createHash('sha256').update(Buffer.from(store.get(a)!.dataB64, 'base64')).digest('hex'), slot: SLOT })),
      endpoints: ['offline:a', 'offline:b'], match: true,
    } }),
    getProgramAccounts: unavailable, getLatestBlockhash: unavailable, simulate: unavailable, send: unavailable,
    getSignatureStatuses: async signatures => signatures.map(signature => ({ signature, slot: SLOT, confirmationStatus: 'confirmed', err: null })),
  };
  return { rpc, now: NOW, store };
}
export function environment(vault = PublicKey.unique().toBase58(), index = '1'): BuildEnv {
  return { vault, multisig: PublicKey.unique().toBase58(), vaultIndex: 0, transactionIndex: index,
    transactionPda: PublicKey.unique().toBase58(), ephemeralSigners: [], timeLockSec: 0 };
}
export function quote(overrides: Partial<PerpQuote> = {}): PerpQuote {
  return { venue: 'jupiter', request: { symbol: 'SOL', side: 'short', notionalUsd: '11', collateralUsd: '10', maxSlippageBps: 300 },
    sizeBase: '0.084615384615384615', expectedPrice: '130', limitPrice: '126.1', feeUsd: '0.0066', carryAprPct: '-2', liquidationPrice: '200', warnings: [], observedAt: NOW,
    ...overrides };
}
export function position(env: BuildEnv): PerpPosition {
  return { venue: 'jupiter', symbol: 'SOL', side: 'short', account: positionAddress(env.vault, CUSTODIES.SOL, USDC_CUSTODY, 'short'), owner: env.vault,
    sizeBase: '0', notionalUsd: '0', entryPrice: '0', markPrice: '130', collateralUsd: '0', unrealizedPnlUsd: '0', liquidationPrice: '0', leverage: '0', health: '0' };
}
export async function positionBytes(env: BuildEnv, size: string, updated = 0): Promise<Buffer> {
  return accountCoder.encode('Position', { owner: new PublicKey(env.vault), pool: new PublicKey(POOL), custody: new PublicKey(CUSTODIES.SOL), collateralCustody: new PublicKey(USDC_CUSTODY),
    openTime: new BN(updated), updateTime: new BN(updated), side: { Short: {} }, price: new BN('130000000'), sizeUsd: new BN(size), collateralUsd: new BN(0), realisedPnlUsd: new BN(0),
    cumulativeInterestSnapshot: new BN(0), lockedAmount: new BN(0), bump: 0 });
}
