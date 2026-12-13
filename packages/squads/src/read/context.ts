import type { AddressLookupTableAccount } from '@solana/web3.js';
import { types } from '@sqds/multisig';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, U64, VerifiedRead } from '@opensquadron/contracts';
import { signingLookupTable } from '@opensquadron/solana';
import { decodeMultisig, requireAddress } from './accounts.ts';
import { pageAddresses, proposalViews, samePair, verified, withReadSignal } from './page.ts';
import { u64 } from './pdas.ts';

export interface ProposalContextOptions extends ReadOptions {
  signal?: AbortSignal;
  expectedTransactionIndex?: U64;
}

function lookupReferences(view: ProposalView) {
  if (view.kind === 'config') return [];
  if (view.kind !== 'vault' || !view.innerMessageB64) throw new Error('Expected a vault or configuration proposal');
  const bytes = Buffer.from(view.innerMessageB64, 'base64');
  const [message, consumed] = types.transactionMessageBeet.deserialize(bytes);
  if (consumed !== bytes.length) throw new Error('Unexpected bytes after stored message');
  return message.addressTableLookups;
}

/** Refresh a proposal for advisory decoding, including its configuration body or address tables.
 * The selected multisig, proposal and transaction must retain their original hashes on the same
 * pair. One further read may establish that both hosts have advanced past an address extension. */
export async function loadProposalContext(
  rpc: Pick<Rpc, 'readVerified'>, view: ProposalView, options: ProposalContextOptions = {},
): Promise<{ transaction: AccountInfo; lookupTables: AddressLookupTableAccount[]; read: VerifiedRead }> {
  const { commitment, signal, expectedTransactionIndex } = options;
  signal?.throwIfAborted();
  if (commitment === 'processed' || view.read.match !== true || view.read.endpoints.length !== 2) {
    throw new Error('Stop: unverified proposal context');
  }
  const base = pageAddresses(view.multisig, [view.index]);
  if (u64(view.index) === 0n || view.pdas.proposal !== base[1] || view.pdas.transaction !== base[2]) {
    throw new Error('Proposal context PDA mismatch');
  }
  let floor = options.minContextSlot ?? 0;
  if (!Number.isSafeInteger(floor) || floor < 0) throw new Error('Invalid context slot');
  const hashes = new Map<Address, string>();
  for (const row of view.read.accounts) {
    if (!Number.isSafeInteger(row.slot) || row.slot < 0 || hashes.has(row.address)) throw new Error('Invalid original account receipt');
    floor = Math.max(floor, row.slot);
    hashes.set(row.address, row.dataHash);
  }
  if (base.some(address => !hashes.has(address))) throw new Error('Incomplete original proposal receipts');
  const references = lookupReferences(view);
  const keys = [...new Set(references.map(ref => ref.accountKey.toBase58()))];
  const addresses = [...base, ...keys];
  if (addresses.length > 100 || new Set(addresses).size !== addresses.length) throw new Error('Invalid proposal context accounts');

  return withReadSignal(signal, async pending => {
    for (let pass = 0; pass < 2; pass++) {
      const context = { commitment, minContextSlot: floor, signal: pending };
      const result = await verified(rpc, addresses, context, true);
      pending.throwIfAborted();
      samePair(result.read, view.read.endpoints);
      for (const row of result.read.accounts) {
        if (hashes.has(row.address) && hashes.get(row.address) !== row.dataHash) {
          throw new Error('Proposal context changed since the verified read');
        }
        hashes.set(row.address, row.dataHash);
      }
      const squadron = requireAddress(result.accounts[0], view.multisig, floor);
      if (expectedTransactionIndex !== undefined &&
          u64(decodeMultisig(squadron).transactionIndex.toString()) !== u64(expectedTransactionIndex)) {
        throw new Error('Squadron transaction index differs from the proposal context');
      }
      const [current] = proposalViews(view.multisig, [view.index], result, floor);
      if (!current || current.kind !== view.kind || current.creator !== view.creator ||
          current.innerMessageB64 !== view.innerMessageB64 || current.status !== view.status ||
          current.statusAt !== view.statusAt || current.stale !== view.stale || current.threshold !== view.threshold ||
          current.rejectCutoff !== view.rejectCutoff || current.executableAt !== view.executableAt || current.vaultIndex !== view.vaultIndex ||
          (['approved', 'rejected', 'cancelled'] as const).some(field => current[field].length !== view[field].length ||
            current[field].some((key, i) => key !== view[field][i]))) {
        throw new Error('Proposal context differs from the selected view');
      }
      const transaction = requireAddress(result.accounts[2], view.pdas.transaction, floor);
      let required = floor;
      const lookupTables = keys.map((key, i) => {
        const info = requireAddress(result.accounts[base.length + i], key, floor);
        const table = signingLookupTable(info, key);
        const { addresses, lastExtendedSlot, lastExtendedSlotStartIndex } = table.state;
        if (addresses.length > 256 || !Number.isSafeInteger(lastExtendedSlot) || lastExtendedSlot > info.slot ||
            lastExtendedSlotStartIndex > addresses.length) throw new Error('Invalid lookup table metadata');
        for (const ref of references) {
          if (ref.accountKey.toBase58() !== key) continue;
          for (const entry of [...ref.writableIndexes, ...ref.readonlyIndexes]) {
            if (entry >= addresses.length) throw new Error('Missing lookup table entry');
            if (entry >= lastExtendedSlotStartIndex) required = Math.max(required, lastExtendedSlot + 1);
          }
        }
        return table;
      });
      if (required <= floor) return { transaction, lookupTables, read: result.read };
      if (!Number.isSafeInteger(required)) throw new Error('Invalid lookup extension slot');
      // A primary slot alone says nothing about a secondary host still at the extension slot.
      floor = Math.max(required, ...result.read.accounts.map(row => row.slot));
    }
    throw new Error('Lookup table extension is not yet verified on both hosts');
  });
}
