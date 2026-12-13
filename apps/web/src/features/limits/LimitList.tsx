import { useMemo, useRef, useState } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Button } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { useAddressBook } from "../addressbook/store.ts";
import { filters, inspectAccess } from "./access.ts";
import type { Filter, Viewer } from "./access.ts";
import { LimitCard } from "./LimitCard.tsx";
import type { PeriodSource } from "./PeriodCheck.tsx";

/** Search stays in this mounted view. Only the verified limit address goes to the proposal flow. */
export function LimitList({ snapshot, names, agents, viewer, uncertain, period, onRemove }: {
  snapshot: SquadronSnapshot;
  period: PeriodSource;
  names: ReadonlyMap<string, string>;
  agents: readonly string[];
  viewer: Viewer | null;
  uncertain: boolean;
  onRemove: ((address: string) => void) | null;
}) {
  const limits = snapshot.spendingLimits;
  const { book } = useAddressBook();
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState(false);
  // Saved aliases take precedence in this list only. The proposal flow never receives them.
  const labels = useMemo(() => {
    if (book.state !== "ready" || !book.entries.length) return names;
    const merged = new Map(names);
    for (const entry of book.entries) merged.set(entry.address, entry.label);
    return merged;
  }, [names, book]);
  const results = useMemo(() => inspectAccess(snapshot, labels, agents, query), [snapshot, labels, agents, query]);
  const rows = results[filter];
  const searching = !!query.trim();
  const active = searching || filter !== "all";
  const mine = viewer && viewer.key === query.trim();
  const showFields = limits.length > 1 || expanded || active;
  const unrestricted = limits.filter(item => !item.destinations.length).length;
  const clear = () => {
    setQuery("");
    setFilter("all");
    field.current?.focus();
  };
  return <>
    <section className="s31-finder" aria-label="Find spending access">
      {book.state !== "ready" && <p className="os-t-caption" role="status" data-testid="s31-labels-unavailable">
        Saved labels are unavailable. Search by full address or <Link to="/addressbook">check the address book</Link>.
      </p>}
      <div className="sx-row">
        <h2 className="os-t-label">{uncertain ? "Last read" : "Limits"} · {limits.length}</h2>
        <div className="s31-shortcuts">
          {limits.length === 1 && !active && <Button small tone="quiet" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>{expanded ? "Hide search" : "Find a key"}</Button>}
          {viewer && <Button small tone="line" testId="s31-mine" aria-pressed={!!mine && filter === "all"}
            onClick={() => {
              setExpanded(true);
              if (mine && filter === "all") clear();
              else { setQuery(viewer.key); setFilter("all"); }
            }}>{viewer.watch ? "Watched key" : "My wallet"}</Button>}
        </div>
      </div>
      {showFields && <>
        <div className="s31-search s31-fields" role="search" aria-label="Spending keys and recipients">
          <label className="s31-field os-t-caption">Full address or local label
            <input type="search" ref={field} data-testid="s31-search" autoComplete="off" autoCorrect="off" autoCapitalize="none"
              spellCheck={false} value={query} placeholder="Find a spender or recipient"
              onChange={event => setQuery(event.currentTarget.value)}
              onKeyDown={event => { if (event.key === "Escape" && active) { event.preventDefault(); clear(); } }} />
          </label>
          <label className="s31-field os-t-caption">Show limits for
            <select data-testid="s31-filter" value={filter} onChange={event => setFilter(event.currentTarget.value as Filter)}>
              {(Object.keys(filters) as Filter[]).map(key => (
                <option value={key} key={key}>{filters[key]} ({results[key].length})</option>
              ))}
            </select>
          </label>
        </div>
        <div className="sx-row s31-results">
          <p role="status" data-testid="s31-count" className="os-t-body-small">
            {uncertain && "Last read · "}{rows.length} of {limits.length} shown
            {searching && <> · Spender on {results.spend.length} · Named recipient on {results.receive.length}</>}
          </p>
          {active && <Button tone="quiet" small testId="s31-clear" onClick={clear}>Clear filters</Button>}
        </div>
        {searching && unrestricted > 0 && (
          <div className="s31-open os-t-caption">
            {unrestricted === 1 ? "1 limit allows" : `${unrestricted} limits allow`} any recipient without naming a key.
            <button type="button" className="sx-link os-t-label" data-testid="s31-open" onClick={() => {
              setQuery(""); setFilter("open"); field.current?.focus();
            }}>Show all unrestricted</button>
          </div>
        )}
      </>}
    </section>
    {rows.length === 0 ? (
      <section className="os-card s31-empty" data-testid="s31-no-matches">
        <h2 className="os-t-heading">No matching limits in this read</h2>
        <p className="os-t-body-small">Check every character of the address, try a local label or clear the filters.</p>
      </section>
    ) : rows.map(row => (
      <LimitCard key={row.item.address} row={row} period={period} vault={snapshot.vaults.find(v => v.index === row.item.vaultIndex)?.address}
        viewer={viewer} searching={searching} onRemove={onRemove ? () => onRemove(row.item.address) : null} />
    ))}
  </>;
}
