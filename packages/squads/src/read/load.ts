import type { AccountInfo, Address, ProposalView, ReadOptions, Rpc, SquadronSnapshot, U64 } from '@opensquadron/contracts';
import { accountFilters, decodeMultisig, requireAddress, spendingLimitView, squadronSnapshot } from './accounts.ts';
import { SQUADS_PROGRAM_ID, proposalPda, u64 } from './pdas.ts';
import { pageAddresses, proposalAt, proposalViews, verified } from './page.ts';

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
    const result = await verified(rpc, pageAddresses(multisig, page), context);
    views.push(...proposalViews(multisig, page, result, info.slot));
  }
  return views;
}
