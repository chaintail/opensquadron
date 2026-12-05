import type { AccountInfo, Ctx } from '@opensquadron/contracts';
import { CUSTODY_DISC, POOL, POSITION_DISC, PROGRAM, REQUEST_DISC, Cursor, addressAt, positionAddress, requestAddress } from './wire.ts';
import { Buffer } from './bytes.ts';

export function accountBytes(account: AccountInfo, discriminator: Buffer, minimum: number): Buffer {
  const b = Buffer.from(account.dataB64, 'base64');
  if (account.owner !== PROGRAM || account.executable || b.length < minimum || !b.subarray(0, 8).equals(discriminator)) {
    throw new Error('Invalid Jupiter account');
  }
  return b;
}
/** Signing-path input comes only from the device's two-endpoint comparison. */
export async function verifiedAccounts(c: Ctx, addresses: string[]): Promise<(AccountInfo | null)[]> {
  const result = await c.rpc.readVerified(addresses);
  if (!result.read.match || result.read.endpoints[0] === result.read.endpoints[1]) throw new Error('Endpoint mismatch');
  if (result.accounts.length !== addresses.length || result.accounts.some((a, i) => a && a.address !== addresses[i])) throw new Error('Account order mismatch');
  return result.accounts;
}
export function custodyMetadata(account: AccountInfo) {
  const b = accountBytes(account, CUSTODY_DISC, 106);
  if (addressAt(b, 8) !== POOL || b[104]! > 18) throw new Error('Invalid custody');
  return { mint: addressAt(b, 40), decimals: b[104]! };
}
export function positionState(account: AccountInfo) {
  const b = accountBytes(account, POSITION_DISC, 210);
  const side: 'long' | 'short' | null = b[152] === 1 ? 'long' : b[152] === 2 ? 'short' : null;
  const owner = addressAt(b, 8), custody = addressAt(b, 72), collateral = addressAt(b, 104);
  if (!side || addressAt(b, 40) !== POOL || positionAddress(owner, custody, collateral, side) !== account.address) throw new Error('Invalid position identity');
  return {
    owner, custody, collateral, side,
    size: b.readBigUInt64LE(161), collateralUsd: b.readBigUInt64LE(169), updated: b.readBigInt64LE(144),
  };
}
export function requestState(account: AccountInfo) {
  const b = accountBytes(account, REQUEST_DISC, 208);
  const cursor = new Cursor(b, 168);
  const opened = cursor.take(8).readBigInt64LE(), updated = cursor.take(8).readBigInt64LE();
  const size = cursor.uint(), collateral = cursor.uint();
  const change = cursor.byte(), type = cursor.byte(), sideTag = cursor.byte();
  const price = cursor.option(() => cursor.uint());
  cursor.option(() => cursor.uint()); // jupiterMinimumOut
  cursor.option(() => cursor.uint()); // preSwapAmount
  cursor.option(() => cursor.uint()); // triggerPrice
  cursor.option(() => cursor.bool()); // triggerAboveThreshold
  const entire = cursor.option(() => cursor.bool());
  const executed = cursor.bool(), index = cursor.uint();
  cursor.byte(); // bump
  cursor.option(() => addressAt(cursor.take(32), 0)); // referral
  const position = addressAt(b, 104);
  if (![1, 2].includes(change) || type !== 0 || ![1, 2].includes(sideTag) || addressAt(b, 40) !== POOL ||
      requestAddress(position, index, change === 1) !== account.address || opened < 0n) throw new Error('Invalid request identity');
  return { owner: addressAt(b, 8), custody: addressAt(b, 72), position, mint: addressAt(b, 136),
    opened, updated, size, collateral, increase: change === 1, side: sideTag === 1 ? 'long' : 'short', price, entire, executed, index };
}

export function requestLifetime(account: AccountInfo): bigint {
  const b = accountBytes(account, Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]), 16);
  const r = new Cursor(b, 8);
  const nameLength = r.take(4).readUInt32LE(); r.take(nameLength);
  const custodies = r.take(4).readUInt32LE(); r.take(custodies * 32);
  r.take(16 + 40 + 72 + 24); // aumUsd, Limit, Fees, PoolApr, per pinned IDL
  const seconds = r.take(8).readBigInt64LE();
  if (seconds <= 0n) throw new Error('Invalid request lifetime');
  return seconds;
}
