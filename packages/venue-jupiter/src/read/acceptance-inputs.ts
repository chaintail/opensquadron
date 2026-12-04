/** Offline acceptance inputs; imported only by tests. */
import { readFileSync } from 'node:fs';
import type { AccountInfo, Ctx, Rpc } from '@opensquadron/contracts';
export const recording: { endpoint: string; slot: number; observedAt: number; blockTime: number; vault: string;
  custodies: string[]; positionAddresses: string[]; accounts: Record<string, AccountInfo> } =
  JSON.parse(readFileSync(new URL('fixtures/mainnet.json', import.meta.url), 'utf8'));
export function context(accounts: Record<string, AccountInfo> = recording.accounts): Ctx {
  const forbidden = async () => { throw new Error('Not a read-path method'); };
  const rpc: Rpc = { endpoint: recording.endpoint,
    getAccount: async address => accounts[address] ?? null,
    getAccounts: async addresses => addresses.map(address => accounts[address] ?? null),
    getProgramAccounts: forbidden, readVerified: forbidden, getLatestBlockhash: forbidden, simulate: forbidden,
    send: forbidden, getSignatureStatuses: forbidden };
  return { rpc, now: recording.observedAt };
}
export function edit(a: AccountInfo, change: (b: Buffer) => void): AccountInfo {
  const b = Buffer.from(a.dataB64, 'base64'); change(b); return { ...a, dataB64: b.toString('base64') };
}
