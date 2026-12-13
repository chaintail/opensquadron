import type { Address, DataHookResult } from "@opensquadron/contracts";
import type { MemberQueryWindow } from "@opensquadron/squads";
import type { DataProvider } from "./provider.ts";

export type RosterOwner = { mode: "watch" | "wallet"; key: Address };

/** What was checked, independent of whether the candidate addresses were readable. */
export interface RosterSearch {
  owner: RosterOwner;
  direct?: "matched" | "absent";
  directError?: unknown;
  memberError?: unknown;
  window?: MemberQueryWindow;
}

export interface RosterDiscovery {
  expected?: RosterOwner | null;
  request: { kind: "initial" }
    | { kind: "retry" | "next"; previous: RosterSearch }
    | { kind: "recheck"; previous: RosterSearch; addresses: readonly Address[] };
  report(search: RosterSearch): void;
  /** A paired read established this address no longer lists the current member. */
  exclude(address: Address): void;
  progress(window: MemberQueryWindow): void;
}

export interface RosterResult {
  rows: DataHookResult<"useSquadrons">;
  unavailable: Address[];
  search?: RosterSearch;
  expanded: boolean;
}

function sameOwner(a: RosterOwner | null | undefined, b: RosterOwner) {
  return a?.mode === b.mode && a.key === b.key;
}

export function nextSearch(search: RosterSearch | undefined) {
  if (!search) return;
  if (search.directError !== undefined || search.memberError !== undefined) return "retry";
  if (search.window && search.window.next < search.window.limit) return "next";
  return undefined;
}

function validate(search: RosterSearch, discovery: RosterDiscovery) {
  const { expected, request } = discovery;
  const { owner, window: w } = search;
  if (!owner.key || (expected !== undefined && !sameOwner(expected, owner)) ||
      (request.kind !== "initial" && !sameOwner(request.previous.owner, owner))) throw new Error("Discovery account changed");
  if (w && (![w.start, w.next, w.end, w.limit, w.pageSize].every(Number.isSafeInteger) ||
    w.start < 0 || w.next < w.start || w.end <= w.start || w.next > w.end || w.end > w.limit ||
    w.limit > 512 || w.limit % 2 !== 0 || w.pageSize < 1 || w.pageSize > 20 ||
    (w.next < w.end && search.memberError === undefined))) throw new Error("Invalid member search coverage");
  if (request.kind === "initial") {
    if (w && w.start !== 0) throw new Error("Missing initial search coverage");
    return;
  }
  const prior = request.previous.window;
  if (request.kind === "retry" && !prior && !w) return;
  if (request.kind === "recheck" || (request.kind === "retry" && request.previous.memberError === undefined)) {
    if (prior?.next !== w?.next || prior?.limit !== w?.limit) throw new Error("Unexpected member search");
  } else if (!w || w.start !== (prior?.next ?? 0) || (prior && (w.limit !== prior.limit || w.pageSize !== prior.pageSize))
    || w.end - w.start > w.pageSize) throw new Error("Member search cursor changed");
}

/** Only an explicit advance requests the next offsets. Ordinary refresh after
 * an extension rechecks those addresses through the pair without rescanning. */
export async function readRoster(provider: DataProvider, signal: AbortSignal, options: {
  expected?: RosterOwner | null;
  previous?: RosterResult;
  advance?: boolean;
  progress?: RosterDiscovery["progress"];
} = {}): Promise<RosterResult> {
  signal.throwIfAborted();
  const { expected, previous, advance } = options;
  const before = previous?.search;
  const kind = advance ? nextSearch(before) : undefined;
  if (advance && !kind) throw new Error("No further member search available");
  if (before && expected !== undefined && !sameOwner(expected, before.owner)) throw new Error("Discovery account changed");
  const missing = new Set<Address>(advance ? previous?.unavailable : []);
  const rows = new Map((advance ? previous?.rows ?? [] : []).map(row => [row.multisig, row]));
  const excluded = new Set<Address>();
  let search: RosterSearch | undefined;
  const discovery: RosterDiscovery = {
    ...(expected === undefined ? {} : { expected }),
    request: kind && before ? { kind, previous: before }
      : previous?.expanded && before ? { kind: "recheck", previous: before,
        addresses: [...new Set([...previous.rows.map(row => row.multisig), ...previous.unavailable])] }
      : { kind: "initial" },
    report(value) {
      if (search) throw new Error("Duplicate discovery report");
      validate(value, discovery);
      search = value;
    },
    exclude: key => excluded.add(key),
    progress: window => { if (!signal.aborted) options.progress?.(window); },
  };
  const current = await provider.read("useSquadrons", {}, {
    signal, discovery, unavailableSquadron: key => { rows.delete(key); missing.add(key); },
  });
  signal.throwIfAborted();
  if (discovery.request.kind !== "initial" && !search) throw new Error("Missing discovery report");
  for (const row of current) { missing.delete(row.multisig); rows.set(row.multisig, row); }
  for (const key of excluded) { missing.delete(key); rows.delete(key); }
  return { rows: [...rows.values()], unavailable: [...missing], ...(search && { search }),
    expanded: !!previous?.expanded || kind === "next" };
}
