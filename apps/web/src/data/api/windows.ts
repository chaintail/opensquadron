import type { ProposalView } from "@opensquadron/contracts";
import type { DataProvider } from "./provider.ts";

interface Page {
  rows: ProposalView[];
  before: string | null;
  checkedOpen: boolean;
  requestedAt: number;
}

function validCursor(index: string): boolean {
  return /^[1-9][0-9]{0,19}$/.test(index) && BigInt(index) <= 18446744073709551615n;
}

export async function historyPage(provider: DataProvider, multisig: string,
  beforeIndex: string | null, signal: AbortSignal): Promise<Page> {
  signal.throwIfAborted();
  if (beforeIndex !== null && !validCursor(beforeIndex)) throw new Error("Invalid proposal page");
  let before: string | null = null;
  let checkedOpen = true;
  const requestedAt = Date.now();
  const rows = await provider.read("useProposals", { multisig }, {
    signal, history: { beforeIndex, report(next, checked) {
      if (next !== null && (!validCursor(next) || beforeIndex !== null && BigInt(next) >= BigInt(beforeIndex))) {
        throw new Error("Unexpected proposal cursor");
      }
      before = next;
      checkedOpen = checked;
    } },
  });
  signal.throwIfAborted();
  if (rows.some(row => row.multisig !== multisig || !validCursor(row.index) ||
    (beforeIndex !== null && BigInt(row.index) >= BigInt(beforeIndex)))) throw new Error("Proposal page changed");
  return { rows, before, checkedOpen, requestedAt };
}

export function combineHistory(pages: readonly Page[]) {
  // A current decision may also occur in an older slice. Keep its verified first-page copy.
  const byIndex = new Map<string, ProposalView>();
  for (const page of pages) for (const row of page.rows) if (!byIndex.has(row.index)) byIndex.set(row.index, row);
  return [...byIndex.values()].sort((a, b) => BigInt(a.index) > BigInt(b.index) ? -1 : 1);
}

export async function readRoster(provider: DataProvider, signal: AbortSignal) {
  signal.throwIfAborted();
  const missing = new Set<string>();
  const rows = await provider.read("useSquadrons", {}, { signal, unavailableSquadron: key => missing.add(key) });
  signal.throwIfAborted();
  return { rows, unavailable: [...missing] };
}

/** Read all non-terminal proposals, including approvals that predate a configuration change.
 * A provider without the optimization can still return the full archive. */
export async function readDecisions(provider: DataProvider, multisig: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const rows = await provider.read("useProposals", { multisig }, { signal, decisionsOnly: true });
  signal.throwIfAborted();
  if (rows.some(row => row.multisig !== multisig || !validCursor(row.index))) throw new Error("Proposal scope changed");
  // Keep the evidence scope intact. A provider may use a wider set when computing its
  // independent health report, which pins both the exact input count and the approvals.
  return rows;
}
