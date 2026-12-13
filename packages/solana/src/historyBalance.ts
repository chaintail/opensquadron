import type { Address, RpcTransaction, U64 } from '@opensquadron/contracts';
import { address, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from './accounts.ts';
import type { historyContext } from './history.ts';
import { array, natural, object, ProtocolError, u64, wireNumber } from './wire.ts';

/** One explicitly selected account. An observation does not establish a sender or the purpose of a transaction. */
export type HistoryBalanceTarget =
  | { kind: 'sol'; address: Address }
  | { kind: 'token'; address: Address; owner: Address; mint: Address; program: Address; decimals: number };
export type HistoryBalance =
  | { kind: 'observed'; beforeRaw: U64; afterRaw: U64 }
  | { kind: 'unavailable'; reason: 'missing' | 'failed' | 'context' | 'unrelated' | 'invalid' | 'different'
      | 'token-before' | 'token-after' | 'identity' };

type Context = ReturnType<typeof historyContext>;
type Row = Record<string, unknown>;
type Token = Extract<HistoryBalanceTarget, { kind: 'token' }>;

export function balanceTarget(input: HistoryBalanceTarget): HistoryBalanceTarget {
  const { kind, address: key } = input;
  address(key);
  if (kind === 'sol') return { kind, address: key };
  const { mint, owner, program, decimals } = input;
  if (kind !== 'token' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255
      || (program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM)
      || new Set([key, owner, mint, program]).size !== 4) throw new ProtocolError('Invalid token balance target');
  return { kind, address: key, owner: address(owner), mint: address(mint), program, decimals };
}

// The ordinary history projection already checked the alphabet and encoded length.
function signature64(text: string) {
  let value = 0n;
  for (const digit of text) value = value * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(digit));
  return value > 0n && Math.ceil(value.toString(16).length / 2) + text.match(/^1*/)![0].length === 64;
}

function valid(ok: boolean): asserts ok {
  if (!ok) throw new ProtocolError('Invalid history balance metadata');
}
function integers(items: unknown): boolean {
  const list = array(items);
  return list.every((n, i) => wireNumber(list, i) && n !== '-0');
}
function strings(items: unknown): boolean {
  const list = array(items);
  return list.every((_, i) => !wireNumber(list, i));
}

function checkedInstructions(items: unknown, keyCount: number, programCount: number): void {
  for (const entry of array(items)) {
    const ix = object(entry);
    valid(wireNumber(ix, 'programIdIndex') && ix.programIdIndex !== '-0' && natural(ix.programIdIndex) < programCount
      && integers(ix.accounts) && array(ix.accounts).every(i => natural(i) < keyCount)
      && !wireNumber(ix, 'data') && typeof ix.data === 'string' && /^[1-9A-HJ-NP-Za-km-z]*$/.test(ix.data));
  }
}

/** Compiled indices refer to static keys, then all loaded writable keys, then all loaded readonly keys.
 * https://solana.com/developers/docs/rpc/json-structures
 */
function orderedKeys(row: Row, tx: RpcTransaction, { header, lookups }: Context) {
  const signed = object(row.transaction);
  const raw = object(signed.message);
  const { signatures, message } = tx.transaction;
  const fields = object(raw.header);
  valid(header !== null && !wireNumber(raw, 'recentBlockhash') && strings(signed.signatures)
    && signatures.every(signature64) && new Set(signatures).size === signatures.length
    && strings(raw.accountKeys) && wireNumber(row, 'slot') && tx.slot > 0
    && (row.blockTime == null || wireNumber(row, 'blockTime'))
    && Object.keys(header).every(name => wireNumber(fields, name) && fields[name] !== '-0'));
  const loaded = tx.meta?.loadedAddresses;
  const writable = loaded?.writable ?? [];
  const readonly = loaded?.readonly ?? [];
  if (row.version === '0') {
    valid(wireNumber(row, 'version') && lookups !== null);
    const tables = new Set<string>();
    let writes = 0, reads = 0;
    for (const [i, [table, w, r]] of lookups.entries()) {
      const source = object(array(raw.addressTableLookups)[i]);
      valid(!tables.has(table) && !wireNumber(source, 'accountKey')
        && integers(source.writableIndexes) && integers(source.readonlyIndexes)
        && w.length + r.length > 0 && new Set([...w, ...r]).size === w.length + r.length);
      tables.add(table);
      writes += w.length;
      reads += r.length;
    }
    valid(writes === writable.length && reads === readonly.length);
    if (lookups.length) {
      const source = object(object(row.meta).loadedAddresses);
      valid(strings(source.writable) && strings(source.readonly));
    }
  } else {
    valid((row.version === 'legacy' || (row.version === '1' && wireNumber(row, 'version')))
      && lookups === null && writable.length + readonly.length === 0);
    if (row.version === '1') {
      const config = object(raw.transactionConfig);
      valid(Object.keys(config).every(key => config[key] === null || wireNumber(config, key)));
    }
  }
  const total = message.accountKeys.length;
  const keys = [...message.accountKeys, ...writable, ...readonly];
  valid(keys.length <= 256 && new Set(keys).size === keys.length);
  checkedInstructions(raw.instructions, keys.length, total);
  let previous = -1;
  for (const item of array(object(row.meta).innerInstructions ?? [])) {
    const group = object(item);
    const index = natural(group.index);
    valid(wireNumber(group, 'index') && group.index !== '-0' && index > previous && index < message.instructions.length);
    checkedInstructions(group.instructions, keys.length, keys.length);
    previous = index;
  }
  const { numRequiredSignatures: required, numReadonlySignedAccounts: readSigned, numReadonlyUnsignedAccounts: readUnsigned } = header;
  function canChange(i: number) {
    if (i < required) return i < required - readSigned;
    if (i < total) return i < total - readUnsigned;
    return i < total + writable.length;
  }
  return { keys, canChange };
}

function lamports(input: unknown, count: number, index: number): U64 {
  const list = array(input);
  valid(list.length === count && integers(list));
  return list.map(u64)[index]!;
}

function tokenRow(input: unknown, count: number, index: number): Row | undefined {
  const seen = new Set<number>();
  let selected: Row | undefined;
  for (const item of array(input ?? [])) {
    const row = object(item);
    const i = natural(row.accountIndex);
    valid(wireNumber(row, 'accountIndex') && row.accountIndex !== '-0' && i < count && !seen.has(i));
    seen.add(i);
    if (i === index) selected = row;
  }
  return selected;
}

function tokenAmount(row: Row, target: Token): U64 | null {
  const data = object(row.uiTokenAmount);
  if (row.owner !== target.owner || row.mint !== target.mint || row.programId !== target.program
    || ['owner', 'mint', 'programId'].some(key => wireNumber(row, key))
    || !wireNumber(data, 'decimals') || data.decimals !== String(target.decimals)) return null;
  valid(!wireNumber(data, 'amount'));
  return u64(data.amount);
}

/** Derive each endpoint's observation independently, retaining no other account's amounts. */
export function historyBalance(row: Row, tx: RpcTransaction, context: Context, target: HistoryBalanceTarget): HistoryBalance {
  if (!tx.meta) return { kind: 'unavailable', reason: 'missing' };
  if (tx.meta.err !== null) return { kind: 'unavailable', reason: 'failed' };
  if (!context.header) return { kind: 'unavailable', reason: 'context' };
  try {
    const meta = object(row.meta);
    if (meta.status !== undefined) valid(JSON.stringify(meta.status) === '{"Ok":null}');
    const { keys, canChange } = orderedKeys(row, tx, context);
    const index = keys.indexOf(target.address);
    if (index < 0) return { kind: 'unavailable', reason: 'unrelated' };
    let beforeRaw: U64 | null, afterRaw: U64 | null;
    if (target.kind === 'sol') {
      if (meta.preBalances == null || meta.postBalances == null) return { kind: 'unavailable', reason: 'missing' };
      beforeRaw = lamports(meta.preBalances, keys.length, index);
      afterRaw = lamports(meta.postBalances, keys.length, index);
    } else {
      const before = tokenRow(meta.preTokenBalances, keys.length, index);
      const after = tokenRow(meta.postTokenBalances, keys.length, index);
      if (!before && !after) return { kind: 'unavailable', reason: 'missing' };
      if (!before) return { kind: 'unavailable', reason: 'token-before' };
      if (!after) return { kind: 'unavailable', reason: 'token-after' };
      beforeRaw = tokenAmount(before, target);
      afterRaw = tokenAmount(after, target);
      if (beforeRaw === null || afterRaw === null) return { kind: 'unavailable', reason: 'identity' };
    }
    valid(beforeRaw === afterRaw || canChange(index));
    return { kind: 'observed', beforeRaw, afterRaw };
  } catch {
    return { kind: 'unavailable', reason: 'invalid' };
  }
}
