import { AddressLookupTableAccount, PublicKey } from '@solana/web3.js';
import type { AccountInfo, Address, SimulationCheck } from '@opensquadron/contracts';
import { array, base64, boolean, ContextSlotBehindError, natural, object, ProtocolError, string, u64 } from './wire.ts';

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const ALT_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
export function address(value: unknown): Address {
  const s = string(value);
  if (new PublicKey(s).toBase58() !== s) throw new ProtocolError('Invalid address');
  return s;
}
export function bytes(dataB64: string): Uint8Array {
  return Uint8Array.from(atob(dataB64), c => c.charCodeAt(0));
}
export async function hash(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(data));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export function account(value: unknown, key: Address, slot: number): AccountInfo | null {
  if (value === null) return null;
  const row = object(value);
  const data = array(row.data);
  if (data.length !== 2 || data[1] !== 'base64') throw new ProtocolError('Expected base64 account data');
  return { address: key, owner: address(row.owner), lamports: u64(row.lamports),
    executable: boolean(row.executable), dataB64: base64(data[0]), slot };
}
export function context(value: unknown, minContextSlot = 0): { slot: number; value: unknown } {
  const row = object(value);
  const slot = natural(object(row.context).slot);
  if (slot < minContextSlot) throw new ContextSlotBehindError(slot, minContextSlot);
  return { slot, value: row.value };
}
export function sameAccount(a: AccountInfo | null, b: AccountInfo | null): boolean {
  if (!a || !b) return a === b;
  return a.address === b.address && a.owner === b.owner && a.lamports === b.lamports &&
    a.executable === b.executable && atob(a.dataB64) === atob(b.dataB64);
}

/** PDA owners are supported by construction; the token program is part of the seed. */
export function associatedTokenAddress(owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM): Address {
  requireTokenProgram(tokenProgram);
  return PublicKey.findProgramAddressSync([
    new PublicKey(owner).toBytes(), new PublicKey(tokenProgram).toBytes(), new PublicKey(mint).toBytes(),
  ], ATA_PROGRAM)[0].toBase58();
}
function requireTokenProgram(program: Address): void {
  if (program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) throw new ProtocolError('Unsupported token program');
}

/** Base token-account layout is shared by Token and Token-2022; extensions follow it. */
export function tokenBalance(info: AccountInfo) {
  requireTokenProgram(info.owner);
  const data = bytes(info.dataB64);
  if (data.length < 165 || (info.owner === TOKEN_PROGRAM && data.length !== 165) ||
      (data.length > 165 && data[165] !== 2) || ![1, 2].includes(data[108]!)) {
    throw new ProtocolError('Invalid token account');
  }
  return { account: info.address, mint: new PublicKey(data.subarray(0, 32)).toBase58(),
    owner: new PublicKey(data.subarray(32, 64)).toBase58(), tokenProgram: info.owner,
    amount: new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true).toString() };
}

/** Decode only after a verified read when the lookup table is used for signing; see `signingLookupTable`. */
export function decodeLookupTable(info: AccountInfo): AddressLookupTableAccount {
  if (info.owner !== ALT_PROGRAM || info.executable) throw new ProtocolError('Invalid lookup-table owner');
  const data = bytes(info.dataB64);
  // ProgramState::LookupTable (u32 1), then the 56-byte metadata whose authority option tag is 0 or 1.
  if (data.length < 56 || (data.length - 56) % 32 !== 0 || (data[21] !== 0 && data[21] !== 1)) throw new ProtocolError('Invalid lookup-table layout');
  return new AddressLookupTableAccount({ key: new PublicKey(info.address), state: AddressLookupTableAccount.deserialize(data) });
}

/**
 * A lookup table a signing device may resolve a message with: the account read for `expected` (after the
 * caller has checked that both endpoints matched), owned by the Address Lookup Table program, not executable,
 * well formed and active. A deactivated table is refused even while the runtime could still resolve it.
 */
export function signingLookupTable(info: AccountInfo | null | undefined, expected: Address): AddressLookupTableAccount {
  address(expected);
  if (!info) throw new ProtocolError(`Lookup table ${expected} does not exist`);
  if (info.address !== expected) throw new ProtocolError(`Lookup table account ${info.address} was read for ${expected}`);
  const table = decodeLookupTable(info);
  if (!table.isActive()) throw new ProtocolError(`Lookup table ${expected} is deactivated`);
  return table;
}

/** Observed pre-state vs simulated post-state; these observations are not an atomic bank snapshot. */
export function balanceDiffs(before: (AccountInfo | null)[], after: (AccountInfo | null)[], addresses: Address[], mintDecimals: Map<Address, number>): SimulationCheck['diffs'] {
  if (before.length !== after.length || addresses.length !== before.length) throw new ProtocolError('Balance account count differs');
  const diffs: SimulationCheck['diffs'] = [];
  addresses.forEach((key, i) => {
    const a = before[i] ?? null;
    const b = after[i] ?? null;
    if ((a && a.address !== key) || (b && b.address !== key)) throw new ProtocolError('Balance account order differs');
    const lamportsBefore = a?.lamports ?? '0';
    const lamportsAfter = b?.lamports ?? '0';
    if (lamportsBefore !== lamportsAfter) diffs.push({ account: key, asset: { mint: 'SOL', decimals: 9 }, before: lamportsBefore, after: lamportsAfter });
    const ta = a && [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(a.owner) ? tokenBalance(a) : null;
    const tb = b && [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(b.owner) ? tokenBalance(b) : null;
    if (ta && tb && (ta.mint !== tb.mint || ta.tokenProgram !== tb.tokenProgram)) throw new ProtocolError('Token identity changed');
    const token = tb ?? ta;
    if (token && (ta?.amount ?? '0') !== (tb?.amount ?? '0')) {
      const decimals = mintDecimals.get(token.mint);
      if (decimals === undefined) throw new ProtocolError('Missing mint decimals');
      diffs.push({ account: key, asset: { mint: token.mint, decimals }, before: ta?.amount ?? '0', after: tb?.amount ?? '0' });
    }
  });
  return diffs;
}

export function mintDecimals(info: AccountInfo): number {
  requireTokenProgram(info.owner);
  const data = bytes(info.dataB64);
  if (data.length < 82 || data[45] !== 1 || (info.owner === TOKEN_PROGRAM && data.length !== 82) ||
      (data.length > 82 && (data.length < 166 || data[165] !== 1))) throw new ProtocolError('Invalid mint');
  return data[44]!;
}
