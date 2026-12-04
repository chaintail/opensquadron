import { generated, types } from '@sqds/multisig';
import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, SquadronSnapshot, U64, VerifiedRead } from '@opensquadron/contracts';
import { accountFilters, decodeMultisig, decodeSquadsAccount, requireAddress, spendingLimitView, squadronSnapshot } from './accounts.ts';
import { SQUADS_PROGRAM_ID, proposalPda, transactionPda, u64 } from './pdas.ts';
import { proposalStatus } from './status.ts';

export interface LoadSquadronOptions extends ReadOptions {
  vaultIndexes?: number[];
  agentKeys?: Address[];
}

/** Projection only. Spending-limit query failures are errors, never an empty allowance list. */
export async function loadSquadron(rpc: Rpc, multisig: Address, options: LoadSquadronOptions = {}): Promise<SquadronSnapshot> {
  const info = requireAddress(await rpc.getAccount(multisig, options), multisig, options.minContextSlot);
  decodeMultisig(info);
  const limits = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters('SpendingLimit', multisig), { ...options, minContextSlot: info.slot });
  const views = limits.map(limit => spendingLimitView(requireAddress(limit, limit.address, info.slot), multisig));
  if (new Set(views.map(v => v.address)).size !== views.length) throw new Error('Duplicate spending limit accounts');
  views.sort((a, b) => a.address.localeCompare(b.address));
  return squadronSnapshot(info, views, options.vaultIndexes, options.agentKeys);
}

export interface LoadProposalsOptions extends ReadOptions {
  /** Newest first. At most 50 proposals; paginate with the last index as beforeIndex. */
  limit?: number;
  beforeIndex?: U64;
  /** Maximum indexes inspected when the endpoint refuses getProgramAccounts. Default 1000. */
  maxScan?: number;
}

async function verified(rpc: Rpc, addresses: Address[], options: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
  const result = await rpc.readVerified(addresses, options);
  const { read } = result;
  if (!read.match || read.endpoints.length !== 2 || !read.endpoints[0] || !read.endpoints[1]
    || read.endpoints[0].replace(/\/$/, '') === read.endpoints[1].replace(/\/$/, '')) {
    throw new Error('Stop: independent RPC endpoints did not match');
  }
  if (result.accounts.length !== addresses.length) throw new Error('Verified account count mismatch');
  await Promise.all(result.accounts.map(async (info, i) => {
    if (!info) return;
    requireAddress(info, addresses[i]!, options.minContextSlot);
    // The receipt hashes an existence tag (1 present, 0 absent) followed by the data (packages/solana).
    const data = Buffer.from(info.dataB64, 'base64'), bytes = new Uint8Array(data.length + 1);
    bytes[0] = 1; bytes.set(data, 1);
    const hash = [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!read.accounts.some(a => a.address === info.address && a.slot === info.slot && a.dataHash === hash)) {
      throw new Error(`Missing verified account receipt: ${info.address}`);
    }
  }));
  return result;
}

function proposalAt(info: AccountInfo, multisig: Address, maxIndex?: bigint) {
  const p = decodeSquadsAccount(info, 'Proposal');
  const index = p.transactionIndex.toString();
  if (p.multisig.toBase58() !== multisig || u64(index) === 0n || (maxIndex !== undefined && u64(index) > maxIndex) || proposalPda(multisig, index) !== info.address) {
    throw new Error(`Proposal PDA, multisig or index mismatch: ${info.address}`);
  }
  return p;
}

/** GPA and index walking discover addresses only. Every returned view uses two-endpoint account reads. */
export async function loadProposals(rpc: Rpc, multisig: Address, options: LoadProposalsOptions = {}): Promise<ProposalView[]> {
  const limit = options.limit ?? 50;
  const maxScan = options.maxScan ?? 1000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(maxScan) || maxScan < 1) throw new Error('Invalid proposal page bounds');
  const initial = await verified(rpc, [multisig], options);
  const info = requireAddress(initial.accounts[0], multisig, options.minContextSlot);
  const m = decodeMultisig(info);
  const highest = u64(m.transactionIndex.toString());
  const before = options.beforeIndex === undefined ? highest + 1n : u64(options.beforeIndex);
  const ceiling = before - 1n < highest ? before - 1n : highest;
  if (ceiling < 1n) return [];
  const context = { commitment: options.commitment, minContextSlot: info.slot };
  let discovered: AccountInfo[] | undefined;
  try {
    discovered = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters('Proposal', multisig), context);
  } catch {
    // Some public providers disable this query. Decode errors below never enter the fallback.
  }
  let indexes: U64[];
  if (discovered !== undefined) {
    const found = discovered.map(account => {
      requireAddress(account, account.address, info.slot);
      return proposalAt(account, multisig).transactionIndex.toString();
    });
    if (new Set(found).size !== found.length) throw new Error('Duplicate proposal accounts');
    indexes = found.filter(index => u64(index) <= ceiling).sort((a, b) => u64(a) > u64(b) ? -1 : 1);
  } else {
    indexes = [];
    let cursor = ceiling;
    let scanned = 0;
    while (cursor >= 1n && indexes.length < limit && scanned < maxScan) {
      const batch: U64[] = [];
      while (cursor >= 1n && batch.length < 100 && scanned < maxScan) {
        batch.push((cursor--).toString()); scanned++;
      }
      const addresses = batch.map(index => proposalPda(multisig, index));
      const accounts = await rpc.getAccounts(addresses, context);
      if (accounts.length !== batch.length) throw new Error('Discovery account count mismatch');
      accounts.forEach((account, i) => {
        if (!account) return; // Closed proposals and transaction-only indexes leave holes.
        requireAddress(account, addresses[i]!, info.slot);
        indexes.push(proposalAt(account, multisig, highest).transactionIndex.toString());
      });
    }
    if (cursor >= 1n && indexes.length < limit) {
      throw new Error(`Proposal index walk exhausted maxScan=${maxScan}; next beforeIndex=${cursor + 1n}`);
    }
  }
  const views: ProposalView[] = [];
  // Include the multisig in each verified group so governance metadata also has a receipt.
  for (let offset = 0; offset < indexes.length && views.length < limit;) {
    const page = indexes.slice(offset, offset + Math.min(40, limit - views.length));
    offset += page.length;
    const addresses = [multisig, ...page.flatMap(index => [proposalPda(multisig, index), transactionPda(multisig, index)])];
    const result = await verified(rpc, addresses, context);
    const currentInfo = requireAddress(result.accounts[0], multisig, info.slot);
    const current = squadronSnapshot(currentInfo, []);
    page.forEach((index, i) => {
      const pInfo = result.accounts[1 + 2 * i];
      if (!pInfo) return; // It may have closed between discovery and verification.
      const p = proposalAt(pInfo, multisig, u64(current.transactionIndex));
      const tInfo = requireAddress(result.accounts[2 + 2 * i], transactionPda(multisig, index), info.slot);
      // Discriminator selection is explicit: malformed vault data is never retried as config data.
      const header = Buffer.from(tInfo.dataB64, 'base64').subarray(0, 8);
      let kind: ProposalView['kind'];
      if (header.equals(Buffer.from(generated.vaultTransactionDiscriminator))) kind = 'vault';
      else if (header.equals(Buffer.from(generated.configTransactionDiscriminator))) kind = 'config';
      else if (header.equals(Buffer.from(generated.batchDiscriminator))) kind = 'batch';
      else throw new Error(`Unknown transaction discriminator: ${tInfo.address}`);
      const accountKind = kind === 'vault' ? 'VaultTransaction' : kind === 'config' ? 'ConfigTransaction' : 'Batch';
      const transaction = decodeSquadsAccount(tInfo, accountKind);
      if (transaction.multisig.toBase58() !== multisig || transaction.index.toString() !== index) throw new Error(`Transaction multisig or index mismatch: ${tInfo.address}`);
      views.push({
        multisig, index, kind, ...proposalStatus(p, current, kind),
        approved: p.approved.map(k => k.toBase58()), rejected: p.rejected.map(k => k.toBase58()), cancelled: p.cancelled.map(k => k.toBase58()),
        creator: transaction.creator.toBase58(), actions: [], flags: [], read: result.read,
        pdas: { proposal: pInfo.address, transaction: tInfo.address },
        ...('vaultIndex' in transaction ? { vaultIndex: transaction.vaultIndex } : {}),
        ...('message' in transaction ? { innerMessageB64: types.transactionMessageBeet.serialize({
          ...transaction.message,
          instructions: transaction.message.instructions.map(ix => ({ ...ix, accountIndexes: [...ix.accountIndexes], data: [...ix.data] })),
          addressTableLookups: transaction.message.addressTableLookups.map(lookup => ({ ...lookup, writableIndexes: [...lookup.writableIndexes], readonlyIndexes: [...lookup.readonlyIndexes] })),
        })[0].toString('base64') } : {}),
      });
    });
  }
  return views;
}
