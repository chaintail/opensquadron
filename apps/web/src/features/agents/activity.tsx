import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Glyph, usd } from "@opensquadron/ui-web";
import type { Briefing } from "@opensquadron/contracts";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { Link } from "../../app/index.ts";
import { firedEvaluation } from "../../panels/why/model.ts";
import { useNow } from "../members/shared.tsx";
import { AgentIssue, PAGE_SIZE } from "./client.ts";
import { Loading, Problem, Section, Stamp } from "./common.tsx";
import { outcome, runPath, trigger, words } from "./model.ts";
import type { Workspace } from "./workspace.ts";

type RecordRow = AgentRunRecord | Briefing;
function cursor(row: RecordRow): string { return "id" in row ? row.id : row.runId; }

function ActivityRow({ row, now, work }: { row: RecordRow; now: number; work: Workspace }) {
  if ("id" in row) return <Link className="ag-row ag-route" to={work.root + "/briefings/" + encodeURIComponent(row.id)}
    data-testid={"s25-entry-" + row.id}>
    <span><strong><Stamp at={row.at} /></strong><small>
      {row.breaches.length === 1 ? "1 breach" : row.breaches.length + " breaches"} · {row.pending.length} awaiting action
    </small></span>
    <span className="os-t-mono-small">{usd(row.nav.navUsd, "halfEven")}</span>
    <Glyph name="right" />
  </Link>;
  const breach = firedEvaluation(row);
  return <Link className="ag-row ag-route" to={runPath(work.base, row.runId)} data-testid={"s22-run-" + row.runId}>
    <span><strong>{trigger(row.trigger)}</strong>
      <small><Stamp at={row.at} now={now} />{breach && <> · <bdi>{words(breach.rule)}</bdi></>}</small></span>
    <span className={row.status === "error" || row.status === "refused-by-guard" ? "ag-warning" : "ag-result"}>
      {outcome(row.status)}
    </span><Glyph name="right" />
  </Link>;
}

/** Cursors are validated against both earlier pages and the member session.
 * No cached pages are rendered alongside a new access error. */
export function Activity({ work, kind, compact = false }: {
  work: Workspace; kind: "runs" | "briefings"; compact?: boolean;
}) {
  const now = useNow(10_000);
  const runs = kind === "runs";
  const list = useInfiniteQuery({
    queryKey: ["agent-activity", work.multisig, work.scope, work.readWindow, kind],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }): Promise<RecordRow[]> => runs
      ? work.client!.runs(signal, pageParam) : work.client!.briefings(signal, pageParam),
    getNextPageParam: (last, _pages, _latest, previous) => {
      const next = last.length === PAGE_SIZE ? cursor(last[last.length - 1]!) : undefined;
      return next && !previous.includes(next) ? next : undefined;
    },
    enabled: work.readWindow !== null && work.privateAccess, retry: false, gcTime: 0, staleTime: 0,
  });
  if (!work.privateAccess || work.readWindow === null) return null;
  const rows = list.data?.pages.flat() ?? [];
  const unstable = rows.some((row, i) => i > 0 && rows[i - 1]!.at < row.at) ||
    new Set(rows.map(cursor)).size !== rows.length;
  const refresh = () => void list.refetch();
  const action = compact ? <Link to={work.root + "/" + kind}>View all</Link> :
    <Button small tone="quiet" onClick={refresh} disabled={list.isFetching}>Refresh</Button>;
  return <Section title={compact ? "Recent runs" : runs ? "Run history" : "Briefing history"}
    id={runs ? "s22-runs" : "s25-history"} action={action} className="ag-activity">
    {list.isPending ? <Loading label={runs ? "Loading runs…" : "Loading briefings…"} /> :
      list.isError || unstable ? <Problem error={list.error ?? new AgentIssue("changed")} retry={refresh} /> :
      rows.length === 0 ? <p className="ag-muted">{runs ? "No runs yet" : "No briefings yet"}</p> :
      <>
        <div className={compact ? "ag-rows ag-latest" : "ag-rows"}>
          {rows.slice(0, compact ? PAGE_SIZE : rows.length).map(row =>
            <ActivityRow row={row} key={cursor(row)} work={work} now={now} />)}
        </div>
        {!compact && list.hasNextPage &&
          <Button tone="line" onClick={() => void list.fetchNextPage()} disabled={list.isFetching}>
            {list.isFetchingNextPage ? "Loading…" : runs ? "Older runs" : "Older briefings"}
          </Button>}
      </>}
  </Section>;
}
