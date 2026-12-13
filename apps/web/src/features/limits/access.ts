import type { SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";

export type Viewer = { key: string; watch: boolean };
type Party = { key: string; name: string; matched: boolean };
export type AccessRow = {
  item: SpendingLimitView;
  /** Preserve the source row when narrowing the list. Actions always use the limit address. */
  index: number;
  spenders: (Party & { outside: boolean; agent: boolean })[];
  recipients: Party[];
};

export const filters = {
  all: "All roles",
  spend: "Spenders",
  receive: "Named recipients",
  outside: "Outside spenders",
  agent: "Known agents",
  open: "Any recipient",
} as const;
export type Filter = keyof typeof filters;

/** A key-shaped search is case-sensitive and can never match a misleading display label. */
export function inspectAccess(snapshot: SquadronSnapshot, names: ReadonlyMap<string, string>, known: readonly string[], query: string) {
  const members = new Map(snapshot.members.map(member => [member.key, member]));
  const agents = new Set(known);
  const value = query.trim();
  const keyOnly = /^[a-zA-Z0-9]{32,44}$/.test(value);
  const label = value.normalize("NFC").toLowerCase();
  const party = (key: string): Party => {
    const name = names.get(key)?.trim() ?? "";
    return { key, name, matched: !value || key === value || (!keyOnly && name.normalize("NFC").toLowerCase().includes(label)) };
  };
  const rows: AccessRow[] = snapshot.spendingLimits.map((item, index) => ({
    item, index, recipients: item.destinations.map(party),
    spenders: item.members.map(key => ({
      ...party(key), outside: !members.has(key), agent: agents.has(key) || members.get(key)?.kind === "agent",
    })),
  }));
  const results: Record<Filter, AccessRow[]> = { all: [], spend: [], receive: [], outside: [], agent: [], open: [] };
  for (const row of rows) {
    const spend = row.spenders.filter(p => p.matched);
    const receive = row.recipients.some(p => p.matched);
    if (!value || spend.length || receive) results.all.push(row);
    if (spend.length) results.spend.push(row);
    if (receive) results.receive.push(row);
    // A co-spender's exceptions do not belong to the searched key.
    if (spend.some(p => p.outside)) results.outside.push(row);
    if (spend.some(p => p.agent)) results.agent.push(row);
    // An empty list authorizes any destination. Nobody is named as a recipient.
    if (!row.recipients.length && (!value || spend.length)) results.open.push(row);
  }
  return results;
}
