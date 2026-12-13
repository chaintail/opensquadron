import type { AccountInfo, Address, ProposalView, Rpc, U64 } from "@opensquadron/contracts";
import { accountFilters, decodeMultisig, decodeSquadsAccount, loadProposalHistory, loadProposals, ProposalHistoryLimitError, proposalPda,
  requireAddress, SQUADS_PROGRAM_ID, type ProposalRangeEvidence } from "@opensquadron/squads";
import type { DataReadContext } from "../api/provider.ts";
import { LiveDataError, unavailable } from "./errors.ts";

const PAGE = 50;
export const EXACT_HISTORY_LIMIT = 10_000n;
type Entry = { info: AccountInfo; index: bigint; finished: boolean };
export type ProposalIndex = Pick<Rpc, "endpoint" | "getProgramAccounts">;
type Scope = { multisig: Address; rpc: Rpc; context: DataReadContext; maxPages?: number; maxKeys?: 10 | 100;
  listingPair?: () => readonly [ProposalIndex, ProposalIndex] };
type Mode = "complete" | "decisions" | "browse" | "recent" | { index: U64 };

/** Stale vault and batch approvals survive settings changes. Stale config proposals cannot execute. */
export function isPending(p: Pick<ProposalView, "status" | "kind" | "stale">): boolean {
  return p.status === "approved" ? p.kind !== "config" || !p.stale
    : !p.stale && (p.status === "draft" || p.status === "active");
}

function entry(info: AccountInfo, multisig: Address, slot: number): Entry {
  const raw = decodeSquadsAccount(requireAddress(info, info.address, slot), "Proposal");
  const index = BigInt(raw.transactionIndex.toString());
  if (index < 1n || raw.multisig.toBase58() !== multisig || proposalPda(multisig, String(index)) !== info.address) {
    throw new LiveDataError("INVALID_DATA", "Proposal address or index differs from the squadron");
  }
  const status = raw.status.__kind;
  return { info, index, finished: status === "Executed" || status === "Rejected" || status === "Cancelled" };
}


function listed(accounts: AccountInfo[], multisig: Address, slot: number, top: bigint) {
  const entries = accounts.map(info => entry(info, multisig, slot));
  if (new Set(entries.map(e => e.info.address)).size !== entries.length) {
    throw new LiveDataError("INVALID_DATA", "Duplicate proposal in the listing");
  }
  return entries.filter(row => row.index <= top).sort((a, b) => a.index > b.index ? -1 : 1);
}

/** A single listing provides optional hints for older decisions. For sparse and very large
 * archives beyond the exact scan budget, require two independent indexes to agree as well.
 */
async function indexedArchive(scope: Scope, top: bigint, slot: number) {
  if (!scope.listingPair) return unavailable("Two indexed connections are needed for a complete archive of this size.");
  const pair = scope.listingPair();
  const hosts = pair.map(source => new URL(source.endpoint).hostname.toLowerCase().replace(/\.$/, ""));
  if (new Set(hosts).size !== 2) throw new LiveDataError("ENDPOINT_MISMATCH", "Archive indexes must be independent");
  const [a, b] = await Promise.all(pair.map(async source => {
    const accounts = await source.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters("Proposal", scope.multisig), { minContextSlot: slot });
    const entries = listed(accounts, scope.multisig, slot, top);
    if (entries.length !== accounts.length) throw new LiveDataError("INVALID_DATA", "The squadron changed. Refresh the proposals.");
    return entries;
  }));
  if (!a || !b || a.length !== b.length || a.some((entry, i) =>
      entry.index !== b[i]?.index || entry.info.dataB64 !== b[i]?.info.dataB64)) {
    throw new LiveDataError("ENDPOINT_MISMATCH", "The archive indexes disagree. Refresh to check again.");
  }
  return a;
}

/** Verify each index of a browsing window, including every apparent gap. A listing is never
 * required to move to an earlier page. The browser can continue beyond a completely empty window.
 */
async function windowRows(scope: Scope, top: bigint, slot: number, hints: Entry[]) {
  const { rpc, context: { signal }, multisig } = scope;
  const bottom = top > BigInt(PAGE) ? top - BigInt(PAGE) + 1n : 1n;
  const rows = hints.filter(row => row.index >= bottom);
  const present = new Set(rows.map(row => row.index));
  const absent: Address[] = [];
  for (let index = top; index >= bottom; index--) {
    if (!present.has(index)) absent.push(proposalPda(multisig, String(index)));
  }
  const size = scope.maxKeys ?? 10;
  const width = size === 100 ? size : 3 * size;
  for (let index = 0; index < absent.length; index += width) {
    signal.throwIfAborted();
    const chunk = absent.slice(index, index + width);
    const parts = await Promise.all(Array.from({ length: Math.ceil(chunk.length / size) }, (_, n) =>
      rpc.getAccounts(chunk.slice(n * size, (n + 1) * size), { minContextSlot: slot })));
    const observed = parts.flat();
    if (observed.length !== chunk.length) throw new LiveDataError("INVALID_DATA", "Incomplete proposal discovery");
    observed.forEach((info, i) => {
      if (info) rows.push(entry(requireAddress(info, chunk[i]!, slot), multisig, slot));
    });
  }
  rows.sort((a, b) => a.index > b.index ? -1 : 1);
  if (bottom > 1n) rows.push(...hints.filter(row => row.index < bottom && !row.finished).slice(0, PAGE));
  return { rows, next: bottom > 1n ? String(bottom) : null };
}

function strictRead(scope: Scope) {
  return { signal: scope.context.signal, maxAccountsPerRead: scope.maxKeys ?? 10, concurrency: scope.maxKeys === 100 ? 1 : 3 };
}

/** A bounded request always walks exact proposal PDAs, even far above the full scan limit.
 * Retain the private coverage report until the provider has decoded all returned rows. */
export async function readArchiveRange(scope: Scope, range: NonNullable<DataReadContext["archiveRange"]>) {
  const { from, to, highest } = range;
  const evidence: ProposalRangeEvidence[] = [];
  const rows = await loadProposalHistory(scope.rpc, scope.multisig, {
    ...strictRead(scope), mode: { from, to }, expectedTransactionIndex: highest, maxScan: 500,
    maxViews: scope.maxPages ? Math.min(500, scope.maxPages * PAGE) : 500,
    onRangeVerified: proof => evidence.push(proof),
  });
  const proof = evidence[0];
  if (!proof || evidence.length !== 1) throw new LiveDataError("INVALID_DATA", "Incomplete proposal range verification");
  return { rows, proof };
}

export async function readHistory(scope: Scope, mode: Mode): Promise<ProposalView[]> {
  const { multisig, rpc, context: { signal, history }, maxPages } = scope;
  const browse = mode === "browse" || mode === "recent";
  const progress = mode === "complete" ? scope.context.archiveProgress : undefined;
  signal.throwIfAborted();
  const common = strictRead(scope);
  if (typeof mode === "object") {
    if (mode.index === "0") throw new LiveDataError("NOT_FOUND", "Proposal not found");
    return loadProposalHistory(rpc, multisig, { ...common, mode });
  }
  const initial = await rpc.readVerified([multisig]);
  const info = requireAddress(initial.accounts[0], multisig);
  const highest = BigInt(decodeMultisig(info).transactionIndex.toString());
  const before = mode === "browse" ? history?.beforeIndex : null;
  if (before != null && (!/^[1-9][0-9]{0,19}$/.test(before) || BigInt(before) > 18446744073709551615n)) {
    throw new LiveDataError("INVALID_DATA", "Invalid proposal page index");
  }
  const top = before && BigInt(before) <= highest ? BigInt(before) - 1n : highest;
  if (top === 0n) {
    if (mode === "browse") history?.report(null, true);
    return [];
  }
  const slot = info.slot;
  if (!browse && highest <= EXACT_HISTORY_LIMIT) {
    try {
      return await loadProposalHistory(rpc, multisig, { ...common, onProgress: progress, mode: mode === "decisions" ? "nonterminal" : "complete",
        minContextSlot: slot, expectedTransactionIndex: String(highest),
        maxViews: mode === "complete" && maxPages ? Math.min(10_000, maxPages * PAGE) : 10_000 });
    } catch (error) {
      if (error instanceof ProposalHistoryLimitError) unavailable("Too many proposals for the configured history limit");
      throw error;
    }
  }

  let selected: Entry[];
  let next: U64 | null = null;
  if (browse) {
    let raw: AccountInfo[] = [];
    if (before == null && mode === "browse") {
      try {
        raw = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters("Proposal", multisig), { minContextSlot: slot });
      } catch {
        signal.throwIfAborted();
        // An unavailable optional index cannot block exact browsing. Invalid rows still fail.
      }
    }
    const hints = listed(raw, multisig, slot, top);
    const page = await windowRows(scope, top, slot, hints);
    selected = page.rows;
    next = page.next;
  } else {
    const entries = await indexedArchive(scope, highest, slot);
    if (mode === "complete" && maxPages && entries.length > maxPages * PAGE) unavailable("Too many proposals for the configured history limit");
    selected = mode === "decisions" ? entries.filter(row => !row.finished) : entries;
  }

  if (!browse && !selected.length) {
    const current = await rpc.readVerified([multisig], { minContextSlot: slot });
    if (current.accounts[0]?.dataB64 !== info.dataB64) {
      throw new LiveDataError("INVALID_DATA", "The squadron changed. Refresh the proposals.");
    }
  }
  const result: ProposalView[] = [];
  if (selected.length) progress?.({ phase: "transactions", checked: 0, total: selected.length });
  for (let i = 0; i < selected.length; i += PAGE) {
    signal.throwIfAborted();
    const page = selected.slice(i, i + PAGE).map(row => row.info);
    const expected = new Map(page.map(row => [row.address, row.dataB64] as const));
    // SQ-01 still verifies the exact multisig, proposal and transaction together for each group.
    const views = await loadProposals({
      ...rpc,
      readVerified: async (keys, options) => {
        if (keys.length === 1 && keys[0] === multisig) return initial;
        const current = await rpc.readVerified(keys, options);
        if (current.accounts[0]?.dataB64 !== info.dataB64) {
          throw new LiveDataError("INVALID_DATA", "The squadron changed. Refresh the proposals.");
        }
        if (!browse && keys.some((address, pos) =>
          expected.has(address) && current.accounts[pos]?.dataB64 !== expected.get(address))) {
          throw new LiveDataError("INVALID_DATA", "The archive changed. Refresh the proposals.");
        }
        return current;
      },
      getProgramAccounts: async () => page,
    }, multisig, { minContextSlot: slot, limit: page.length });
    if (!browse && views.length !== page.length) {
      throw new LiveDataError("INVALID_DATA", "The archive changed. Refresh the proposals.");
    }
    result.push(...views);
    signal.throwIfAborted();
    progress?.({ phase: "transactions", checked: result.length, total: selected.length });
  }
  signal.throwIfAborted();
  progress?.({ phase: "final", checked: 0, total: 1 });
  signal.throwIfAborted();
  if (mode === "browse") history?.report(next, next === null);
  return result;
}
