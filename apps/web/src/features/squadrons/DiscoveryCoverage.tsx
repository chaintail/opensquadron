import { Button } from "@opensquadron/ui-web";
import { ReadErrorText, useIdentity } from "../../app/index.ts";
import { useAvailableSquadrons } from "../../data/api/index.ts";
import "./coverage.css";

/** A wallet and a watch of that same key have different lookup requirements. */
export function useKeySquadrons(enabled = true) {
  const { identity } = useIdentity();
  return useAvailableSquadrons({ enabled, owner: identity.mode === "none" ? null : identity });
}

type Query = ReturnType<typeof useKeySquadrons>;

function activity(query: Query) {
  const window = query.progress;
  if (window) {
    return `Checking member positions. ${window.next - window.start} of ${window.end - window.start} lookups complete.`;
  }
  if (query.search?.directError !== undefined && query.search.memberError === undefined) return "Checking the watched address…";
  return "Checking member positions…";
}

function action(query: Query) {
  if (query.searching) return "Stop search";
  if (query.searchError) return "Retry search";
  const search = query.search;
  if (search?.directError !== undefined) return search.memberError === undefined ? "Retry address check" : "Retry both checks";
  if (search?.memberError !== undefined) return "Retry member search";
  const w = search?.window;
  if (!w || w.next % 2 || w.pageSize % 2) return "Continue member search";
  const count = Math.min(w.limit - w.next, w.pageSize) / 2;
  return count === 1 ? "Check next position" : `Check next ${count} positions`;
}

function scope(query: Query, failed: boolean, empty: boolean) {
  const w = query.search?.window;
  if (!w) return failed ? null : "Couldn’t confirm which member positions were checked.";
  // Each member position has two layouts. Half a position is never a checked position.
  const checked = Math.floor(w.next / 2);
  if (checked === 0) return "No member position was fully checked.";
  const positions = checked === 1 ? "the first member position" : `the first ${checked} member positions`;
  const prefix = empty ? "No matches in " : "Checked ";
  return prefix + positions + ". " + (w.next === w.limit
    ? "Search limit reached. You can still add a squadron by address."
    : "This key may appear farther down a larger group’s member list.");
}

/** Shared by all discovery views. Saved addresses and individual read failures stay separate. */
export function DiscoveryCoverage({ query, testId, emptyId }: { query: Query; testId: string; emptyId?: string }) {
  const { search, searching, searchError } = query;
  if (!search || query.isError) return null;
  const direct = search.directError !== undefined;
  const members = search.memberError !== undefined;
  const failed = direct || members || !!searchError;
  const empty = !searching && !failed && !query.data?.length && !query.unavailable.length;
  return (
    <section className="os-discovery" aria-label="Member search" data-testid={testId}>
      <div role="status" className="os-t-body-small">
        {!searching && failed ? (
          <div>
            {direct ? "Couldn’t check if the watched address is a squadron. " : null}
            {members ? "Member search interrupted. " : null}
            {searchError ? "The search didn’t finish. " : null}
            <ReadErrorText error={searchError ?? search.memberError ?? search.directError} fallback="You can still add a squadron by address." />
          </div>
        ) : null}
        <div className="os-muted" data-testid={empty ? emptyId : undefined}>{searching ? activity(query) : scope(query, failed, empty)}</div>
      </div>
      {query.next || query.expanded ? (
        <div className="os-discovery-buttons">
          {query.next ? (
            <Button small disabled={query.isFetching && !searching}
              onClick={searching ? () => void query.cancelSearch() : query.advance}>
              {action(query)}
            </Button>
          ) : null}
          {query.expanded && !searching ? (
            <Button small tone="quiet" disabled={query.isFetching} onClick={() => void query.restartSearch()}>Start over</Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
