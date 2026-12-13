import { Button } from "@opensquadron/ui-web";
import { ReadErrorText, readFailure } from "../../app/index.ts";
import type { useProposalHistory } from "../../data/api/index.ts";
import "./history.css";

type History = ReturnType<typeof useProposalHistory>;

/** The failed request belongs to an earlier page. Retain the first page, its
 * last observed time and its own retry path. */
export function firstPageFailure(query: History) {
  return query.isFetchNextPageError || query.isFetchingNextPage
    ? { failed: false, retrying: false, error: null }
    : readFailure(query);
}

interface Props {
  query: History;
  screen: "s09" | "s15";
  end?: boolean;
  onRefresh?: () => void;
}

export function HistoryControls({ query, screen, end, onRefresh }: Props) {
  if (!query.data || !query.hasNextPage) return null;
  const failure = readFailure(query);
  const failed = query.isFetchNextPageError || (query.isFetchingNextPage && failure.failed);
  const disabled = query.isFetching || query.isRefetchError || query.fetchStatus === "paused";
  const count = query.data.length;
  const id = screen + (end ? "-earlier-end" : "-earlier");
  const label = query.isFetchingNextPage ? "Loading earlier…" : failed ? "Retry earlier" : "Load earlier";
  const page = query.nextBeforeIndex;
  return (
    <div className="proposal-history os-t-body-small" data-end={end} data-testid={id + "-scope"}>
      {!end ? <p role="status">
        {count === 1 ? "1 proposal loaded." : count ? `${count} proposals loaded.` : "No proposals in this range."}
        {" "}Search and filters cover the loaded {screen === "s09" ? "proposals" : "executions"}.
        {screen === "s09" && !query.checkedOpen ? " Older proposals may still need a vote or execution." : null}
      </p> : null}
      {failed ? <p className="proposal-history-error" role={end ? undefined : "alert"} data-testid={id + "-error"}>
        <ReadErrorText error={failure.error} retrying={failure.retrying} fallback="Couldn’t load earlier proposals." />
        {" "}Loaded rows are still here.
      </p> : null}
      <div>
        <Button small disabled={disabled} testId={id} onClick={() => {
          if (!disabled) void query.fetchNextPage({ cancelRefetch: false });
        }}>{label}</Button>
        {onRefresh ? <Button small disabled={query.isFetching} onClick={onRefresh} testId={screen + "-refresh-list"}>
          {query.isRefetching ? "Refreshing…" : "Refresh list"}
        </Button> : null}
        {page && <span className="os-t-caption" role={end ? undefined : "status"} data-testid={id + "-cursor"}>
          Before #{page}
        </span>}
      </div>
    </div>
  );
}
