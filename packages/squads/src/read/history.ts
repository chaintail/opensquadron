import type { Address, ProposalView, ReadOptions, Rpc, U64 } from '@opensquadron/contracts';
import { decodeMultisig, requireAddress } from './accounts.ts';
import { pageAddresses, proposalAt, proposalViews, samePair, verified, withReadSignal } from './page.ts';
import { proposalPda, u64 } from './pdas.ts';

/** Progress for a strict full archive or an inclusive range read. Counts are bounded by the scan
 * and payload limits. These are work counts, never partially verified rows. */
export interface ProposalHistoryProgress {
  phase: 'indexes' | 'transactions' | 'final';
  checked: number;
  total: number;
}

/** Entries omitted from retained had confirmed absent proposal accounts. */
export interface ProposalRangeEvidence {
  multisig: Address;
  from: U64;
  to: U64;
  highest: U64;
  checked: number;
  retained: U64[];
  endpoints: [string, string];
}

export interface ProposalHistoryOptions extends ReadOptions {
  /** All retained rows, just nonterminal rows, the newest retained rows plus older nonterminal
   * rows, an exact index or an inclusive range of up to 500 indexes. Default complete.
   * Ranges require the observed transaction ceiling, even far beyond the full scan bound. */
  mode?: 'complete' | 'nonterminal' | { recent: number } | { index: U64 } | { from: U64; to: U64 };
  /** Reject a scan whose verified ceiling differs from the calling projection. */
  expectedTransactionIndex?: U64;
  /** Inclusive summary bounds. Exact lookups are independent of the scan ceiling. */
  maxScan?: number;
  maxViews?: number;
  /** Default 100 keys and one paired call at a time. Use 10 keys for keyless browser endpoints. */
  maxAccountsPerRead?: number;
  concurrency?: number;
  /** Only for an explicit range, after the final group check, including for all-absent ranges. */
  onRangeVerified?: (evidence: ProposalRangeEvidence) => void;
  /** Complete archives and ranges. Resolving the entire read is the only success signal. */
  onProgress?: (progress: ProposalHistoryProgress) => void;
  signal?: AbortSignal;
}

export class ProposalHistoryLimitError extends Error {
  override name = 'ProposalHistoryLimitError';
}

function bounded(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError('Invalid proposal history bounds');
  return value;
}

function rangeBounds(mode: ProposalHistoryOptions['mode'], expected?: U64) {
  if (!mode || typeof mode !== 'object' || !('from' in mode || 'to' in mode)) return;
  if (!('from' in mode && 'to' in mode) || 'index' in mode || 'recent' in mode ||
      Object.keys(mode).length !== 2 || !Object.hasOwn(mode, 'from') || !Object.hasOwn(mode, 'to')) {
    throw new RangeError('Invalid proposal range mode');
  }
  function index(value: unknown) {
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) throw new RangeError('Invalid proposal range index');
    return u64(value);
  }
  const first = index(mode.from), last = index(mode.to);
  if (last < first || last > index(expected) || last - first >= 500n) throw new RangeError('Invalid proposal range bounds');
  return { first, last };
}

/** Exact paired reads only, for read-only projections. A gap is a verified absent PDA. No listing
 * can hide an older record. Never publishes a partial result, even when an RPC ignores cancellation. */
export async function loadProposalHistory(rpc: Rpc, multisig: Address, options: ProposalHistoryOptions = {}): Promise<ProposalView[]> {
  const { signal, commitment, expectedTransactionIndex, mode = 'complete' } = options;
  signal?.throwIfAborted();
  const maxScan = bounded(options.maxScan ?? 10_000, 1, 10_000);
  const maxViews = bounded(options.maxViews ?? 5_000, 1, 10_000);
  const keys = bounded(options.maxAccountsPerRead ?? 100, 3, 100);
  const concurrency = bounded(options.concurrency ?? 1, 1, 3);
  const range = rangeBounds(mode, expectedTransactionIndex);
  if (!range && options.onRangeVerified) throw new RangeError('Expected a bounded proposal range');
  // Reserve one key for the group. For complete and range reads, fill the rest
  // with intact header/transaction pairs. The RPC still applies the smaller
  // provider limit independently on each leg of the verified read.
  const capacity = Math.floor((keys - 1) / 2);
  const exhaustive = mode === 'complete' || !!range;
  const payloads = exhaustive ? capacity : Math.min(40, capacity);
  const recent = typeof mode === 'object' && 'recent' in mode ? bounded(mode.recent, 1, 50) : 0;
  const exact = typeof mode === 'object' && 'index' in mode ? u64(mode.index) : undefined;
  if (exact === 0n || (exact === undefined && !recent && !exhaustive && mode !== 'nonterminal')) {
    throw new RangeError('Invalid proposal history mode or index');
  }
  if (commitment === 'processed') throw new Error('Verified history needs confirmed or finalized reads');
  const initialSlot = bounded(options.minContextSlot ?? 0, 0, Number.MAX_SAFE_INTEGER);
  return withReadSignal(signal, async pending => {
    let endpoints: [string, string] | undefined;
    let latestSlot = initialSlot;
    async function check(addresses: Address[], minContextSlot: number) {
      pending.throwIfAborted();
      const context = { commitment, minContextSlot, signal: pending };
      const result = await verified(rpc, addresses, context, true);
      pending.throwIfAborted();
      samePair(result.read, endpoints);
      endpoints ??= [...result.read.endpoints];
      for (const receipt of result.read.accounts) latestSlot = Math.max(latestSlot, receipt.slot);
      return result;
    }
    const initial = await check([multisig], initialSlot);
    const info = requireAddress(initial.accounts[0], multisig, initialSlot);
    const highest = u64(decodeMultisig(info).transactionIndex.toString());
    if (expectedTransactionIndex !== undefined && u64(expectedTransactionIndex) !== highest) {
      throw new Error('Squadron transaction index changed before proposal history');
    }
    const unchanged = (result: Awaited<ReturnType<typeof check>>) => {
      if (result.accounts[0]?.dataB64 !== info.dataB64) throw new Error('Squadron changed during proposal history');
    };
    if (highest === 0n || (exact !== undefined && exact > highest)) return [];
    if (exact !== undefined) {
      const page = [exact.toString()];
      const result = await check(pageAddresses(multisig, page), info.slot);
      unchanged(result);
      return proposalViews(multisig, page, result, info.slot);
    }
    const first = range?.first ?? 1n, last = range?.last ?? highest;
    const span = last - first + 1n;
    if (span > BigInt(maxScan)) throw new ProposalHistoryLimitError('Proposal history exceeds the index scan bound');
    function progress(phase: ProposalHistoryProgress['phase'], checked: number, total: number) {
      pending.throwIfAborted();
      if (exhaustive) options.onProgress?.({ phase, checked, total });
      pending.throwIfAborted();
    }
    // Only bounded counts cross into number. Both indexes remain exact u64 values.
    const count = Number(span);
    progress('indexes', 0, count);
    const selected: { index: U64; hash: string }[] = [];
    let retained = 0;
    // Use exact bigint indexes. Consume concurrent groups in index order even if reads finish out of order.
    for (let cursor = last; cursor >= first;) {
      const floor = range ? latestSlot : info.slot;
      const group: Promise<Awaited<ReturnType<typeof check>>>[] = [];
      while (group.length < concurrency && cursor >= first) {
        const addresses: Address[] = [];
        for (let j = 0; j < keys && cursor >= first; j++, cursor--) addresses.push(proposalPda(multisig, cursor.toString()));
        group.push(check(addresses, floor));
      }
      for (const { accounts, read } of await Promise.all(group)) {
        for (const header of accounts) {
          if (header === null) continue;
          const p = proposalAt(header, multisig, highest);
          const status = p.status.__kind;
          const terminal = status === 'Executed' || status === 'Rejected' || status === 'Cancelled';
          retained++;
          if (terminal && !exhaustive && retained > recent) continue;
          if (selected.length >= maxViews) throw new ProposalHistoryLimitError('Proposal page bound reached during history');
          const hash = read.accounts.find(a => a.address === header.address)!.dataHash;
          selected.push({ index: p.transactionIndex.toString(), hash });
        }
      }
      progress('indexes', Number(last - cursor), count);
    }
    const views: ProposalView[] = [];
    if (selected.length) progress('transactions', 0, selected.length);
    const indexSlot = latestSlot;
    for (let start = 0; start < selected.length;) {
      const floor = range ? latestSlot : indexSlot;
      const group: Promise<ProposalView[]>[] = [];
      while (group.length < concurrency && start < selected.length) {
        const chunk = selected.slice(start, start + payloads);
        start += chunk.length;
        const page = chunk.map(row => row.index);
        group.push(check(pageAddresses(multisig, page), floor).then(result => {
          unchanged(result);
          for (const [i, row] of chunk.entries()) {
            const header = result.accounts[1 + i * 2];
            if (!header || !result.read.accounts.some(a => a.address === header.address && a.dataHash === row.hash)) {
              throw new Error('Proposal changed during history');
            }
          }
          return proposalViews(multisig, page, result, floor);
        }));
      }
      for (const rows of await Promise.all(group)) views.push(...rows);
      progress('transactions', views.length, selected.length);
    }
    progress('final', 0, 1);
    // Also check governance after an all-absent or all-terminal pass with no selected payloads.
    const final = await check([multisig], latestSlot);
    unchanged(final);
    if (range) {
      pending.throwIfAborted();
      options.onRangeVerified?.({
        multisig, from: first.toString(), to: last.toString(), highest: highest.toString(),
        checked: count, retained: views.map(row => row.index), endpoints: [...final.read.endpoints],
      });
      pending.throwIfAborted();
    }
    return views;
  });
}
