import { PublicKey } from '@solana/web3.js';
import type { AccountInfo, BuildEnv, Ctx } from '@opensquadron/contracts';
import { BuildEnvSchema } from '@opensquadron/contracts';
import { multiply, toRaw } from '@opensquadron/risk';
import { addressAt, CORE, DEX, LOADER, SQUADS, u64 } from './wire.ts';

export class PercolatorWriteError extends Error {
  readonly reason: 'endpointMismatch' | 'invalidAccount' | 'openLeg' | 'unsettledCapital' | 'collateralCap' | 'portfolioSelection' | 'invalidEnvironment';
  constructor(reason: PercolatorWriteError['reason'], message: string) { super(message); this.name = 'PercolatorWriteError'; this.reason = reason; }
}
export function invalid(message: string): never { throw new PercolatorWriteError('invalidAccount', message); }
export async function verified(c: Ctx, addresses: string[]): Promise<(AccountInfo | null)[]> {
  if (!addresses.length) invalid('Verification requires accounts');
  const result = await c.rpc.readVerified(addresses);
  if (!result.read.match || !result.read.endpoints[0] || !result.read.endpoints[1] || result.read.endpoints[0] === result.read.endpoints[1]) {
    throw new PercolatorWriteError('endpointMismatch', 'Independent RPC accounts do not match');
  }
  if (result.accounts.length !== addresses.length || result.accounts.some((a, i) => a && a.address !== addresses[i])) invalid('Account order mismatch');
  return result.accounts;
}
export function bytes(account: AccountInfo | null | undefined, owner: string, size: number, magic?: number): Buffer {
  if (!account || account.owner !== owner || account.executable) invalid('Account owner mismatch');
  const b = Buffer.from(account.dataB64, 'base64');
  if (b.length !== size || (magic !== undefined && b.readUInt32LE(0) !== magic)) invalid('Account layout mismatch');
  return b;
}
export function portfolio(account: AccountInfo | null | undefined, owner?: string) {
  const b = bytes(account, CORE, 976, 0x4f4c4650);
  if (addressAt(b, 24) !== DEX || (owner && addressAt(b, 56) !== owner)) invalid('Portfolio identity mismatch');
  const legs = [];
  for (let offset = 144; offset + 104 <= b.length; offset += 104) {
    if (b[offset] === 0) continue;
    if (b[offset] !== 1 || b[offset + 1]! > 2) invalid('Invalid portfolio leg');
    legs.push({ market: addressAt(b, offset + 16), side: b[offset + 1]!, basis: b.readBigUInt64LE(offset + 48),
      entryK: b.readBigUInt64LE(offset + 56), pnl: b.readBigUInt64LE(offset + 64), locked: b.readBigUInt64LE(offset + 96) });
  }
  if (b.readUInt32LE(4) !== legs.length) invalid('Portfolio leg count mismatch');
  return { owner: addressAt(b, 56), capital: b.readBigUInt64LE(88), matcher: addressAt(b, 112), legs,
    locked: b.readBigUInt64LE(16), mm: b.readBigUInt64LE(96), im: b.readBigUInt64LE(104) };
}
export function market(account: AccountInfo | null | undefined) {
  const b = bytes(account, CORE, 416, 0x50544b4d);
  if (addressAt(b, 16) !== DEX) invalid('Market DEX mismatch');
  return { status: b[4], deficitMode: b[5]!, mark: b.readBigUInt64LE(112), oracleSlot: b.readBigUInt64LE(120), maxStaleness: b.readBigUInt64LE(144),
    ramp: b.readBigUInt64LE(152), realizedPool: b.readBigUInt64LE(216), insFronted: b.readBigUInt64LE(232), totalPosPnl: b.readBigUInt64LE(240),
    oiLong: b.readBigUInt64LE(256), oiShort: b.readBigUInt64LE(264),
    rawLong: b.readBigUInt64LE(272), rawShort: b.readBigUInt64LE(280), adlLong: b.readBigUInt64LE(288), adlShort: b.readBigUInt64LE(296),
    kLong: b.readBigUInt64LE(304), kShort: b.readBigUInt64LE(312) };
}
export async function ownedPortfolios(c: Ctx, owner: string): Promise<AccountInfo[]> {
  const candidates = await c.rpc.getProgramAccounts(CORE, [
    { dataSize: 976 },
    { memcmp: { offset: 24, bytesB58: DEX } },
    { memcmp: { offset: 56, bytesB58: owner } },
  ]);
  const addresses = [...new Set(candidates.map(a => a.address))];
  // Always verify the DEX and owner accounts alongside any discovered portfolios so readVerified never receives [].
  const query = [...new Set([DEX, owner, ...addresses])];
  const accounts = await verified(c, query);
  const byAddress = new Map(query.map((addr, i) => [addr, accounts[i]]));
  bytes(byAddress.get(DEX), CORE, 208, 0x58454450);
  return addresses.map(addr => {
    const account = byAddress.get(addr);
    portfolio(account, owner);
    return account!;
  });
}
export function env(e: BuildEnv): void {
  BuildEnvSchema.parse(e);
  const tx = PublicKey.findProgramAddressSync([Buffer.from('multisig'), new PublicKey(e.multisig).toBuffer(), Buffer.from('transaction'), u64(BigInt(e.transactionIndex))], new PublicKey(SQUADS))[0];
  const vault = PublicKey.findProgramAddressSync([Buffer.from('multisig'), new PublicKey(e.multisig).toBuffer(), Buffer.from('vault'), Buffer.from([e.vaultIndex])], new PublicKey(SQUADS))[0];
  if (tx.toBase58() !== e.transactionPda || vault.toBase58() !== e.vault) throw new PercolatorWriteError('invalidEnvironment', 'Squads transaction or vault PDA mismatch');
}
export function ephemeral(e: BuildEnv): string {
  const expected = PublicKey.findProgramAddressSync([Buffer.from('multisig'), new PublicKey(e.transactionPda).toBuffer(), Buffer.from('ephemeral_signer'), Buffer.from([0])], new PublicKey(SQUADS))[0].toBase58();
  if (e.ephemeralSigners[0] !== expected) throw new PercolatorWriteError('invalidEnvironment', 'Missing Squads ephemeral signer zero');
  return expected;
}
export const programData = (program: string) => PublicKey.findProgramAddressSync([new PublicKey(program).toBuffer()], new PublicKey(LOADER))[0].toBase58();
export const RENT = 'SysvarRent111111111111111111111111111111111';
export async function portfolioRent(c: Ctx): Promise<bigint> {
  const [account] = await verified(c, [RENT]);
  const b = bytes(account, 'Sysvar1111111111111111111111111111111111111', 17);
  // Convert the protocol's f64 configuration once; all lamport arithmetic stays exact.
  const threshold = b.readDoubleLE(8);
  if (!Number.isFinite(threshold) || threshold <= 0) invalid('Invalid rent exemption threshold');
  return BigInt(toRaw(multiply(((976n + 128n) * b.readBigUInt64LE(0)).toString(), threshold.toString()), 0, 'ceil'));
}
