import type { RpcCompiledInstruction, RpcTransaction } from '@opensquadron/contracts';
import { address } from './accounts.ts';
import { array, natural, object, ProtocolError, u64 } from './wire.ts';

function requireValid(ok: boolean, reason: string): void {
  if (!ok) throw new ProtocolError(reason);
}

function limit(value: unknown): number | null {
  if (value === null) return null;
  const n = Number(u64(value));
  requireValid(n <= 0xffff_ffff, 'Invalid v1 resource limit');
  return n;
}

/** Only for read-only inspection of static keys. This is not signing evidence. */
export interface StaticHistoryHeader {
  numRequiredSignatures: number;
  numReadonlySignedAccounts: number;
  numReadonlyUnsignedAccounts: number;
}

function lookupIndexes(value: unknown): number[] {
  const indexes = array(value).map(natural);
  requireValid(indexes.every(i => i <= 255), 'Invalid address lookup index');
  return indexes;
}

function budget(raw: Record<string, unknown>) {
  const config = object(raw.transactionConfig);
  requireValid(Object.keys(config).length === 4, 'Invalid v1 transaction configuration');
  return [
    limit(config.computeUnitLimit), limit(config.heapSize), limit(config.loadedAccountsDataSizeLimit),
    config.priorityFee === null ? null : u64(config.priorityFee),
  ];
}

/**
 * Compare the omitted message context without widening the shared history
 * contract. Reduced legacy responses can still provide the ordinary projection,
 * never static account privileges. parseWire preserves integers as strings.
 * https://solana.com/developers/docs/rpc/http/gettransaction
 */
export function historyContext(
  version: unknown, raw: Record<string, unknown>, tx: RpcTransaction,
): { context: string; staticHeader: StaticHistoryHeader | null } {
  const v1 = version === '1';
  requireValid(v1 || version === undefined || version === 'legacy' || version === '0', 'Unsupported transaction version');
  requireValid(v1 || !Object.hasOwn(raw, 'transactionConfig'), 'Unexpected transaction configuration');
  const loaded = tx.meta?.loadedAddresses;
  const hasLoaded = !!(loaded?.writable?.length || loaded?.readonly?.length);
  requireValid(!v1 || (!Object.hasOwn(raw, 'addressTableLookups') && !hasLoaded), 'Unexpected v1 address lookup');
  const lookups = raw.addressTableLookups == null ? null : array(raw.addressTableLookups).map(entry => {
    const table = object(entry);
    return [address(table.accountKey), lookupIndexes(table.writableIndexes), lookupIndexes(table.readonlyIndexes)];
  });
  const complete = version !== undefined && raw.header !== undefined && raw.recentBlockhash !== undefined;
  requireValid(!v1 || complete, 'Incomplete v1 message');
  let blockhash: string | null = null;
  if (raw.recentBlockhash !== undefined) {
    try { blockhash = address(raw.recentBlockhash); }
    catch { throw new ProtocolError('Invalid history blockhash'); }
  }

  const { message, signatures } = tx.transaction;
  const keyCount = message.accountKeys.length;
  let header: StaticHistoryHeader | null = null;
  if (raw.header !== undefined) {
    const fields = object(raw.header);
    const required = natural(fields.numRequiredSignatures);
    const signed = natural(fields.numReadonlySignedAccounts);
    const unsigned = natural(fields.numReadonlyUnsignedAccounts);
    requireValid(keyCount <= (v1 ? 255 : 256) && new Set(message.accountKeys).size === keyCount
      && required <= 255 && required === signatures.length && required > signed
      && required + unsigned <= keyCount, 'Invalid history account header');
    header = { numRequiredSignatures: required, numReadonlySignedAccounts: signed, numReadonlyUnsignedAccounts: unsigned };
  }

  const isStatic = complete && !hasLoaded && (version === '0' ? lookups?.length === 0 : lookups === null);
  if (isStatic) {
    const check = (ix: RpcCompiledInstruction) => {
      requireValid(ix.programIdIndex < keyCount && ix.accounts.every(index => index < keyCount), 'Invalid history account index');
    };
    message.instructions.forEach(check);
    for (const group of tx.meta?.innerInstructions ?? []) {
      requireValid(group.index < message.instructions.length, 'Invalid history inner instruction index');
      group.instructions.forEach(check);
    }
  }
  return {
    context: JSON.stringify([version, header, blockhash, lookups, v1 ? budget(raw) : null]),
    staticHeader: isStatic ? header : null,
  };
}
