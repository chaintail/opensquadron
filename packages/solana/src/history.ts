import type { RpcCompiledInstruction, RpcTransaction } from '@opensquadron/contracts';
import { address } from './accounts.ts';
import { natural, object, ProtocolError, u64 } from './wire.ts';

function requireValid(ok: boolean, reason: string): void {
  if (!ok) throw new ProtocolError(reason);
}

function limit(value: unknown): number | null {
  if (value === null) return null;
  const n = Number(u64(value));
  requireValid(n <= 0xffff_ffff, 'Invalid v1 resource limit');
  return n;
}

/**
 * Keep v1 metadata for the duration of the two-provider comparison. The shared
 * history interface returns instructions and account keys only. This is never
 * used to infer fees from compute-budget instructions or to authorize signing.
 *
 * parseWire preserves every integer as a decimal string, including priorityFee.
 * https://solana.com/developers/docs/rpc/http/gettransaction
 */
export function historyContext(
  version: unknown, raw: Record<string, unknown>, tx: RpcTransaction,
): string {
  if (version !== '1') {
    requireValid(version === undefined || version === 'legacy' || version === '0', 'Unsupported transaction version');
    requireValid(!Object.hasOwn(raw, 'transactionConfig'), 'Unexpected transaction configuration');
    return version === '0' ? '0' : 'legacy';
  }

  const config = object(raw.transactionConfig);
  requireValid(Object.keys(config).length === 4, 'Invalid v1 transaction configuration');
  const budget = [
    limit(config.computeUnitLimit), limit(config.heapSize), limit(config.loadedAccountsDataSizeLimit),
    config.priorityFee === null ? null : u64(config.priorityFee),
  ];
  const loaded = tx.meta?.loadedAddresses;
  requireValid(!Object.hasOwn(raw, 'addressTableLookups') && !loaded?.writable?.length && !loaded?.readonly?.length,
    'Unexpected v1 address lookup');

  const { message, signatures } = tx.transaction;
  const keyCount = message.accountKeys.length;
  const header = object(raw.header);
  const required = natural(header.numRequiredSignatures);
  const signed = natural(header.numReadonlySignedAccounts);
  const unsigned = natural(header.numReadonlyUnsignedAccounts);
  requireValid(keyCount <= 255 && new Set(message.accountKeys).size === keyCount
    && required === signatures.length && required > signed && required + unsigned <= keyCount, 'Invalid v1 account header');
  const check = (ix: RpcCompiledInstruction) => {
    requireValid(ix.programIdIndex < keyCount && ix.accounts.every(index => index < keyCount), 'Invalid v1 account index');
  };
  message.instructions.forEach(check);
  for (const group of tx.meta?.innerInstructions ?? []) {
    requireValid(group.index < message.instructions.length, 'Invalid v1 inner instruction index');
    group.instructions.forEach(check);
  }

  let blockhash: string;
  try { blockhash = address(raw.recentBlockhash); }
  catch { throw new ProtocolError('Invalid v1 blockhash'); }
  return JSON.stringify([1, required, signed, unsigned, blockhash, budget]);
}
