/** "Squadrons for this key": the same rows as S03, to open from the connect screen. */
import { readFailure } from "../../app/index.ts";
import { ReadIssue } from "./ReadIssue.tsx";
import { DiscoveryCoverage, useKeySquadrons } from "./DiscoveryCoverage.tsx";
import { useBehindRecheck } from "../../data/live/useBehindRecheck.ts";
import { Line, List, RosterSkeleton } from "../connect/bridge/ui.tsx";
import { Row, toRowModel } from "./Rows.tsx";
import { addSquadron, openSquadron } from "./book.ts";
import { classifyDiscover } from "./state.ts";
import { useBook } from "./useBook.ts";
import { UnavailableSquadrons } from "./UnavailableSquadrons.tsx";

export function Discovered() {
  const found = useKeySquadrons();
  const { book, change } = useBook();
  const state = classifyDiscover({ isPending: found.isPending, isError: found.isError, error: found.error, count: found.data?.length ?? 0 });
  useBehindRecheck(state.autoRecheck, () => found.refetch());
  const failure = readFailure(found);
  if (failure.failed && !state.autoRecheck) {
    return <ReadIssue testId="s01-discovered-error" error={failure.error} retrying={failure.retrying}
      retry={() => void found.refetch()} fallback="Squadrons did not load. You can still add a multisig by address." />;
  }
  if (state.kind === "loading") return <>
    <span className="os-sr" role="status">Looking for squadrons for this key…</span>
    <RosterSkeleton rows={2} label="Squadrons for this key" testId="s01-discovered-loading" />
  </>;
  const items = found.data ?? [];
  if (!found.search && state.kind === "empty" && !found.unavailable.length) return <Line testId="s01-discovered-empty">No matches in this search.</Line>;
  return <>
    {items.length ? <List label="Squadrons for this key" testId="s01-discovered">
      {items.map((item) => (
        <Row key={item.multisig} row={toRowModel(item, book.names[item.multisig], failure.failed)} current={book.current === item.multisig} onOpen={(m) => change((b) => openSquadron(addSquadron(b, m), m))} />
      ))}
    </List> : null}
    <UnavailableSquadrons query={found} testId="s01-unavailable" names={book.names} />
    <DiscoveryCoverage query={found} testId="s01-search" emptyId="s01-discovered-empty" />
  </>;
}
