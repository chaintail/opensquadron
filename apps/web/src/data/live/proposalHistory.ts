import type { AccountInfo, Address, ProposalView, Rpc, U64 } from "@opensquadron/contracts";
import { accountFilters, decodeMultisig, decodeSquadsAccount, loadProposals, proposalPda,
  requireAddress, SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import type { DataReadContext } from "../api/provider.ts";
import { LiveDataError, unavailable } from "./errors.ts";

const PAGE = 50;
type Entry = { info: AccountInfo; index: bigint; finished: boolean };
type Scope = { multisig: Address; rpc: Rpc; context: DataReadContext; maxPages?: number };
type Mode = "complete" | "decisions" | "browse" | { index: U64 };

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

/** The indexed endpoint is used only to find candidate addresses. A listing cannot clear an open
 * decision. Re-read apparently finished headers from both endpoints before omitting their payload.
 */
async function decisions(scope: Scope, entries: Entry[], slot: number): Promise<Entry[]> {
  const open = entries.filter(row => !row.finished);
  const finished = entries.filter(row => row.finished);
  const { rpc, context: { signal }, multisig } = scope;
  // Keep the request fan-out small on the public pair. No old token or lookup metadata is needed.
  for (let start = 0; start < finished.length; start += 30) {
    signal.throwIfAborted();
    const chunk = finished.slice(start, start + 30);
    const parts = await Promise.all([0, 10, 20].filter(n => n < chunk.length).map(n =>
      rpc.getAccounts(chunk.slice(n, n + 10).map(e => e.info.address), { minContextSlot: slot })));
    const rows = parts.flat();
    if (rows.length !== chunk.length) throw new LiveDataError("INVALID_DATA", "Proposal header count changed");
    rows.forEach((info, i) => {
      if (!info) return;
      const expected = chunk[i]!.info.address;
      const actual = entry(requireAddress(info, expected, slot), multisig, slot);
      if (!actual.finished) open.push(actual);
    });
  }
  return open.sort((a, b) => a.index > b.index ? -1 : 1);
}

/** Keep discovery finite when GPA is disabled. A sparse window can have no rows but still offer an
 * older cursor. A consumer needing a complete result gets an error rather than a fabricated count.
 */
async function walk(scope: Scope, start: bigint, slot: number, browse: boolean) {
  const { rpc, context: { signal }, multisig } = scope;
  const rows: Entry[] = [];
  let cursor = start;
  let empty = 0;
  // One non-indexed summary must not launch an unbounded scan on a large u64 ceiling.
  const scanBudget = 10000n;
  while (cursor > 0n) {
    signal.throwIfAborted();
    const addresses: Address[] = [];
    for (let i = 0; i < PAGE && cursor > 0n; ++i, --cursor) addresses.push(proposalPda(multisig, String(cursor)));
    const accounts = await rpc.getAccounts(addresses, { minContextSlot: slot });
    if (accounts.length !== addresses.length) throw new LiveDataError("INVALID_DATA", "Incomplete proposal discovery");
    for (const [i, info] of accounts.entries()) {
      if (!info) {
        if (!browse && ++empty >= 1000 && (cursor > 0n || i + 1 < accounts.length)) {
          unavailable("The provider cannot list older proposals. Browse by index or use an indexed RPC.");
        }
        continue;
      }
      rows.push(entry(requireAddress(info, addresses[i]!, slot), multisig, slot));
      empty = 0;
    }
    if (browse) break;
    if (cursor > 0n && start - cursor >= scanBudget) unavailable("The provider cannot scan this much history. Browse by index or use an indexed RPC.");
    if (scope.maxPages && rows.length > scope.maxPages * PAGE) unavailable("Too many proposals for the configured history limit");
  }
  return { rows, next: cursor > 0n ? String(cursor + 1n) : null };
}

/** Reuse one discovery per request. SQ-01 checks each selected proposal and transaction, including
 * the discriminator, PDA, matching multisig and paired receipt. Never reuse this data for signing.
 */
export async function readHistory(scope: Scope, mode: Mode): Promise<ProposalView[]> {
  const { multisig, rpc, context: { signal, history }, maxPages } = scope;
  const browse = mode === "browse";
  signal.throwIfAborted();
  const initial = await rpc.readVerified([multisig]);
  const info = requireAddress(initial.accounts[0], multisig);
  const highest = BigInt(decodeMultisig(info).transactionIndex.toString());
  const before = browse ? history?.beforeIndex : null;
  if (before != null && (!/^[1-9][0-9]{0,19}$/.test(before) || BigInt(before) > 18446744073709551615n)) {
    throw new LiveDataError("INVALID_DATA", "Invalid proposal page index");
  }
  const top = before && BigInt(before) <= highest ? BigInt(before) - 1n : highest;
  if (top === 0n) {
    if (browse) history?.report(null, true);
    return [];
  }
  const slot = info.slot;
  let raw: AccountInfo[] | undefined;
  if (typeof mode === "object") {
    if (BigInt(mode.index) > highest || BigInt(mode.index) < 1n) return [];
    const address = proposalPda(multisig, mode.index);
    const exact = await rpc.getAccount(address, { minContextSlot: slot });
    raw = exact ? [requireAddress(exact, address, slot)] : [];
  } else try {
    raw = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters("Proposal", multisig), { minContextSlot: slot });
  } catch {
    signal.throwIfAborted();
    // Unsupported program listings can fall back to exact PDA reads. Parsing errors never do.
  }

  let selected: Entry[];
  let next: U64 | null = null;
  if (raw === undefined) {
    const found = await walk(scope, top, slot, browse);
    selected = mode === "decisions" ? found.rows.filter(row => !row.finished) : found.rows;
    next = found.next;
  } else {
    const entries = raw.map(row => entry(row, multisig, slot));
    if (new Set(entries.map(e => e.info.address)).size !== entries.length) {
      throw new LiveDataError("INVALID_DATA", "Duplicate proposal in the listing");
    }
    const rows = entries.filter(row => row.index <= top).sort((a, b) => a.index > b.index ? -1 : 1);
    if (browse) {
      selected = rows.slice(0, PAGE);
      if (rows.length > PAGE) {
        next = String(selected.at(-1)!.index);
        // Surface older decisions on the first page too. These are discovery hints only.
        if (before == null) selected.push(...rows.slice(PAGE).filter(row => !row.finished).slice(0, PAGE));
      }
    } else if (mode === "decisions") {
      selected = await decisions(scope, rows, slot);
    } else {
      if (maxPages && rows.length > maxPages * PAGE) unavailable("Too many proposals for the configured history limit");
      selected = rows;
    }
  }

  const result: ProposalView[] = [];
  for (let i = 0; i < selected.length; i += PAGE) {
    signal.throwIfAborted();
    const page = selected.slice(i, i + PAGE).map(row => row.info);
    // Each page shares the original discovery floor. Its proposal/transaction group still
    // re-reads governance from the pair. A block advancing mid-page cannot age out our discovery.
    const views = await loadProposals({
      ...rpc,
      readVerified: (keys, options) => keys.length === 1 && keys[0] === multisig
        ? Promise.resolve(initial) : rpc.readVerified(keys, options),
      getProgramAccounts: async () => page,
    }, multisig, {
      minContextSlot: slot, limit: page.length,
    });
    result.push(...views);
  }
  signal.throwIfAborted();
  if (browse) history?.report(next, next === null);
  return result;
}
