import { PublicKey, type AddressLookupTableAccount } from '@solana/web3.js';
import { types } from '@sqds/multisig';
import { VerifiedReadSchema, verifiedDataHash } from '@opensquadron/contracts';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, U64, VerifiedRead } from '@opensquadron/contracts';
import { signingLookupTable } from '@opensquadron/solana';
import { decodeMultisig, requireAddress } from './accounts.ts';
import { pageAddresses, proposalViews, samePair, verified, withReadSignal } from './page.ts';
import { u64 } from './pdas.ts';

type TableReadOptions = ReadOptions & { signal?: AbortSignal };
type TableRead = { lookupTables: AddressLookupTableAccount[]; read: VerifiedRead };

export interface ProposalContextOptions extends ReadOptions {
  signal?: AbortSignal;
  expectedTransactionIndex?: U64;
}

/** Only the largest referenced entry in each table is needed to check its length and warm-up. */
function tableUses(messages: string[]) {
  const uses = new Map<Address, number>();
  for (const encoded of messages) {
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.toString('base64') !== encoded) throw new Error('Invalid compact message encoding');
    const [message, consumed] = types.transactionMessageBeet.deserialize(bytes);
    const { accountKeys, numSigners, numWritableSigners, numWritableNonSigners } = message;
    if (consumed !== bytes.length || accountKeys.length === 0 || numSigners > accountKeys.length ||
        numWritableSigners > numSigners || numWritableNonSigners > accountKeys.length - numSigners ||
        new Set(accountKeys.map(key => key.toBase58())).size !== accountKeys.length) {
      throw new Error('Invalid stored message');
    }
    let count = accountKeys.length;
    for (const ref of message.addressTableLookups) {
      const entries = [...ref.writableIndexes, ...ref.readonlyIndexes];
      if (entries.length === 0) throw new Error('Empty lookup table reference');
      count += entries.length;
      const key = ref.accountKey.toBase58();
      uses.set(key, Math.max(uses.get(key) ?? -1, ...entries));
    }
    if (count > 256 || message.instructions.some(ix => ix.programIdIndex >= count ||
        ix.accountIndexes.some(index => index >= count))) throw new Error('Invalid stored message index');
  }
  return uses;
}

async function tableContext(
  rpc: Pick<Rpc, 'readVerified'>, parent: VerifiedRead, selected: Address[], messages: string[],
  options: TableReadOptions, requireAccounts: boolean,
): Promise<TableRead & { accounts: AccountInfo[]; floor: number }> {
  const { commitment, signal, minContextSlot = 0 } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0) throw new Error('Invalid context slot');
  const checked = VerifiedReadSchema.safeParse(parent);
  if (commitment === 'processed' || !checked.success || !checked.data.match) throw new Error('Stop: unverified proposal context');
  const original = checked.data;
  samePair(original);
  if (!selected.length || selected.length > 100 || new Set(selected).size !== selected.length) {
    throw new Error('Invalid proposal context accounts');
  }
  const base = [...selected];
  const receipts = new Map(original.accounts.map(row => [row.address, row]));
  if (receipts.size !== original.accounts.length) throw new Error('Duplicate original account receipt');
  const uses = tableUses(messages);
  const keys = [...uses.keys()];
  const addresses = [...base, ...keys];
  if (addresses.length > 100 || new Set(addresses).size !== addresses.length) throw new Error('Invalid proposal context accounts');
  const absent = await verifiedDataHash(null);
  const hashes = new Map<Address, string>();
  let floor = minContextSlot;
  let current = true;
  for (const address of base) {
    const row = receipts.get(address);
    if (!row || row.dataHash === absent) throw new Error('Incomplete original proposal receipts');
    if (new PublicKey(address).toBase58() !== address) throw new Error('Invalid context address');
    if (row.slot < minContextSlot) current = false;
  }
  for (const row of original.accounts) {
    floor = Math.max(floor, row.slot);
    hashes.set(row.address, row.dataHash);
  }
  signal?.throwIfAborted();
  if (!requireAccounts && !keys.length && current) return { accounts: [], lookupTables: [], read: original, floor };

  return withReadSignal(signal, async pending => {
    for (let pass = 0; pass < 2; pass++) {
      const context = { commitment, minContextSlot: floor, signal: pending };
      const result = await verified(rpc, addresses, context, true);
      pending.throwIfAborted();
      samePair(result.read, original.endpoints);
      for (const row of result.read.accounts) {
        if (hashes.has(row.address) && hashes.get(row.address) !== row.dataHash) {
          throw new Error('Proposal context changed since the verified read');
        }
        hashes.set(row.address, row.dataHash);
      }
      const accounts = base.map((address, i) => requireAddress(result.accounts[i], address, floor));
      let required = floor;
      const lookupTables = keys.map((key, i) => {
        const info = requireAddress(result.accounts[base.length + i], key, floor);
        const table = signingLookupTable(info, key);
        const { addresses, lastExtendedSlot, lastExtendedSlotStartIndex } = table.state;
        if (addresses.length > 256 || !Number.isSafeInteger(lastExtendedSlot) || lastExtendedSlot > info.slot ||
            lastExtendedSlotStartIndex > addresses.length) throw new Error('Invalid lookup table metadata');
        const highest = uses.get(key)!;
        if (highest >= addresses.length) throw new Error('Missing lookup table entry');
        if (highest >= lastExtendedSlotStartIndex) required = Math.max(required, lastExtendedSlot + 1);
        return table;
      });
      if (required <= floor) return { accounts, lookupTables, read: result.read, floor };
      if (!Number.isSafeInteger(required)) throw new Error('Invalid lookup extension slot');
      // A primary slot alone says nothing about a secondary host still at the extension slot.
      floor = Math.max(required, ...result.read.accounts.map(row => row.slot));
    }
    throw new Error('Lookup table extension is not yet verified on both hosts');
  });
}

/** Resolve tables across compact messages from already validated parent and child accounts.
 * The caller verifies each child's layout, PDA and message before calling. This binds the supplied
 * subset to its original receipts and verifies the union of tables on the same host pair. */
export async function loadVerifiedTables(
  rpc: Pick<Rpc, 'readVerified'>, parent: VerifiedRead, addresses: Address[], messages: string[], options: TableReadOptions = {},
): Promise<TableRead> {
  const { lookupTables, read } = await tableContext(rpc, parent, addresses, messages, options, false);
  return { lookupTables, read };
}

/** Refresh a proposal for advisory decoding, including its configuration body or address tables.
 * The selected multisig, proposal and transaction must retain their original hashes on the same
 * pair. One further read may establish that both hosts have advanced past an address extension. */
export async function loadProposalContext(
  rpc: Pick<Rpc, 'readVerified'>, view: ProposalView, options: ProposalContextOptions = {},
): Promise<{ transaction: AccountInfo; lookupTables: AddressLookupTableAccount[]; read: VerifiedRead }> {
  const base = pageAddresses(view.multisig, [view.index]);
  if (u64(view.index) === 0n || view.pdas.proposal !== base[1] || view.pdas.transaction !== base[2]) {
    throw new Error('Proposal context PDA mismatch');
  }
  if (view.kind !== 'config' && (view.kind !== 'vault' || !view.innerMessageB64)) {
    throw new Error('Expected a vault or configuration proposal');
  }
  const messages = view.kind === 'config' ? [] : [view.innerMessageB64!];
  const result = await tableContext(rpc, view.read, base, messages, options, true);
  if (options.expectedTransactionIndex !== undefined &&
      u64(decodeMultisig(result.accounts[0]!).transactionIndex.toString()) !== u64(options.expectedTransactionIndex)) {
    throw new Error('Squadron transaction index differs from the proposal context');
  }
  const [current] = proposalViews(view.multisig, [view.index], result, result.floor);
  if (!current || current.kind !== view.kind || current.creator !== view.creator ||
      current.innerMessageB64 !== view.innerMessageB64 || current.status !== view.status ||
      current.statusAt !== view.statusAt || current.stale !== view.stale || current.threshold !== view.threshold ||
      current.rejectCutoff !== view.rejectCutoff || current.executableAt !== view.executableAt || current.vaultIndex !== view.vaultIndex ||
      (['approved', 'rejected', 'cancelled'] as const).some(field => current[field].length !== view[field].length ||
        current[field].some((key, i) => key !== view[field][i]))) {
    throw new Error('Proposal context differs from the selected view');
  }
  return { transaction: result.accounts[2]!, lookupTables: result.lookupTables, read: result.read };
}
