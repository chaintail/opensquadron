import { TOKEN_PROGRAM_IDS, type DataHookParams, type ProposalView, type ValuedBalance } from "@opensquadron/contracts";
import type { AccountBalance, DataProvider } from "./provider.ts";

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

/** Keep idle balances and open legs in one query. A trader can switch between them across reads. */
/**
 * Never pair an address with a balance from another request or another vault.
 * Source-free providers (such as older fixtures) do not imply an associated account.
 */
export async function readAccountBalances(provider: DataProvider, params: DataHookParams<"useBalances">,
  signal: AbortSignal): Promise<readonly AccountBalance[]> {
  let reported: AccountBalance[] | undefined;
  const balances = await provider.read("useBalances", params, {
    signal,
    tokenAccounts(rows) {
      signal.throwIfAborted();
      if (reported) throw new Error("Duplicate token account report");
      reported = structuredClone([...rows]);
    },
  });
  signal.throwIfAborted();
  const accounts = reported;
  const seen = new Set<string>();
  const mismatch = "Token accounts could not be reconciled. Refresh your holdings.";
  if (accounts && accounts.length !== balances.length) throw new Error(mismatch);
  return balances.map((row, index) => {
    const proof = accounts?.[index];
    const evidence = proof?.tokenAccount;
    const native = row.asset.mint === "SOL";
    if ((params.vaultIndex !== undefined && row.vaultIndex !== params.vaultIndex) ||
        (accounts && (row.holder !== "vault" || !proof || proof.owner !== row.owner || proof.vaultIndex !== row.vaultIndex ||
          proof.holder !== row.holder || proof.asset.mint !== row.asset.mint ||
          proof.asset.decimals !== row.asset.decimals || proof.amount !== row.amount || native === !!evidence))) {
      throw new Error(mismatch);
    }
    // A contract row never supplies its own evidence.
    const { tokenAccount: _, ...balance } = row as AccountBalance;
    if (!evidence) return balance;
    if (!evidence.address || seen.has(evidence.address) || !TOKEN_PROGRAM_IDS.includes(evidence.program) ||
        !Number.isSafeInteger(evidence.slot) || evidence.slot < 0 || typeof evidence.associated !== "boolean" ||
        !["initialized", "frozen", "unsupported"].includes(evidence.state)) throw new Error(mismatch);
    seen.add(evidence.address);
    return { ...balance, tokenAccount: evidence };
  });
}

export async function readVenueAccounts(provider: DataProvider, multisig: string, signal: AbortSignal) {
  let reported: ValuedBalance[] | undefined;
  const positions = await provider.read("usePositions", { multisig }, {
    signal,
    idleBalances(rows) {
      if (reported) throw new Error("Duplicate idle balance report");
      reported = structuredClone([...rows]);
    },
  });
  signal.throwIfAborted();
  const idle = reported ?? [];
  const seen = new Set<string>();
  for (const row of idle) {
    const key = row.holder + ":" + row.owner;
    if (row.holder !== "phoenix" || !row.owner || row.valueUsd == null || !row.price ||
        seen.has(key) || positions.some(p => p.venue === row.holder && p.owner === row.owner)) {
      throw new Error("Venue account balances could not be reconciled. Refresh your holdings.");
    }
    seen.add(key);
  }
  return { positions, idle };
}

/** Count network time toward an Activity display's lifetime. No renewal on a cache hit.
 * Never share a display age with voting, proposals, or the account signing reader. */
export function ledgerLifetime(
  state: { data?: { requestedAt: number; scope: string }; dataUpdatedAt: number },
  scope: string,
  freshMs: number,
  now: number,
): number {
  const { data, dataUpdatedAt } = state;
  if (!data || data.scope !== scope || !Number.isSafeInteger(data.requestedAt) || data.requestedAt <= 0 ||
      !Number.isSafeInteger(dataUpdatedAt) || dataUpdatedAt < data.requestedAt || dataUpdatedAt > now ||
      !Number.isSafeInteger(freshMs) || freshMs <= 0) return 0;
  return Math.max(0, Math.min(60_000, freshMs) - (dataUpdatedAt - data.requestedAt));
}
