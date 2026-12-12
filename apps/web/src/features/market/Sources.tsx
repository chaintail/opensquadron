/**
 * S17 Data sources (docs/design/screens/cut23/S17-data-sources.md).
 *
 * Design intent: a judge or signer checks where every market number comes from and that each
 * provider endpoint was really called a moment ago. Targets: first endpoint row top at most 0.20 of
 * the window height on desktop and 0.28 on a phone, an endpoint row at least 52 px (60 px on a
 * phone), 44 px hit areas, no filled button. A drawer from the right edge on desktop, a sheet from
 * the bottom on a phone. Never an endpoint without its last live call time; a retained answer is
 * never shown as live.
 */
import { useEffect, useMemo, useState } from "react";
import type { ReactElement } from "react";
import { Glyph, IconButton, Sheet, Table, age } from "@opensquadron/ui-web";
import type { Column } from "@opensquadron/ui-web";
import type { CallLogEntry, UnixMs } from "@opensquadron/contracts";
import { MAX_MINTS } from "../../data/market/prices.ts";
import { useCallLog, useBalances, usePrices } from "../../data/api/index.ts";
import { isRpcFailure, rateLimit, ReadErrorText, readWait, useSettings } from "../../app/index.ts";
import { Attribution, RefreshGlyph, useNow } from "./parts.tsx";
import { GROUP_NAMES, STATUS_WORDS, callTime, clockSeconds, groups, heldAssets, logRows, logText, statusText } from "./model.ts";
import type { EndpointRow, GroupModel, GroupStatus } from "./model.ts";

const STATUS_GLYPH: Record<GroupStatus, "check" | "bang" | "x"> = { live: "check", slow: "bang", cached: "bang", down: "x" };
const PAGE = 50;
/** A little longer than the sheet takes to leave (`motion.exitMs` plus its lead), so nothing empties while it sinks. */
const EXIT_MS = 400;

/** A path that breaks only after a slash. */
function PathText({ path }: { path: string }): ReactElement {
  const parts = path.split("/");
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 ? "/" : ""}
          {i > 0 ? <wbr /> : null}
          {p}
        </span>
      ))}
    </>
  );
}

function Row({ row, index, now }: { row: EndpointRow; index: number; now: UnixMs }): ReactElement {
  const tone = row.state === "ok" ? undefined : row.state === "cached" || row.state === "limited" ? "review" : row.state === "notInPlan" ? "muted" : "stop";
  return (
    <li className="s17-row" data-testid={`s17-endpoint-${row.provider}-${index}`} data-state={row.state}>
      <span className="s17-path os-t-mono">
        <PathText path={row.path} />
      </span>
      {row.state === "notInPlan" ? (
        <span className="s17-note os-t-label os-faint">Not in plan</span>
      ) : (
        <span className="s17-meta">
          <span className="s17-time os-t-mono-small" data-testid="s17-endpoint-time">
            {row.lastLiveAt !== undefined ? (
              <>
                <span className="os-faint">Last live call</span> {callTime(row.lastLiveAt, now)} <span className="os-faint">{age(now - row.lastLiveAt)}</span>
              </>
            ) : (
              <span className="os-faint">No live call</span>
            )}
          </span>
          <span className={tone ? `s17-code os-t-mono-small s17-code--${tone}` : "s17-code os-t-mono-small"}>{row.statusText}</span>
          {row.latencyMs !== undefined ? <span className="s17-lat os-t-mono-small os-faint">{`${row.latencyMs} ms`}</span> : null}
        </span>
      )}
    </li>
  );
}

function Group({ group, now }: { group: GroupModel; now: UnixMs }): ReactElement {
  return (
    <section className="s17-group" data-testid={`s17-group-${group.id}`} aria-labelledby={`s17-group-${group.id}-name`}>
      <header className="s17-group__head">
        <h3 className="os-t-heading" id={`s17-group-${group.id}-name`}>
          {group.name}
        </h3>
        {group.id === "cmc" ? <span className="os-src">CMC</span> : null}
        <span className={`s17-status s17-status--${group.status} os-t-label`} data-testid={`s17-status-${group.id}`}>
          <Glyph name={STATUS_GLYPH[group.status]} />
          {STATUS_WORDS[group.status]}
        </span>
        {group.cacheMs !== undefined ? <span className="s17-cache os-t-mono-small os-faint">{`Cache ${age(group.cacheMs)}`}</span> : null}
      </header>
      <ul className="s17-rows">
        {group.rows.map((r, i) => (
          <Row key={r.key} row={r} index={i} now={now} />
        ))}
      </ul>
      {group.id === "coingecko" ? <Attribution testId="s17-attribution" /> : null}
    </section>
  );
}

type LogRow = CallLogEntry & { path: string };

function LogTable({ calls, now }: { calls: readonly CallLogEntry[]; now: UnixMs }): ReactElement {
  const [shown, setShown] = useState(PAGE);
  const rows = useMemo(() => logRows(calls), [calls]);
  const columns: Column<LogRow>[] = [
    { key: "time", head: "Time", mono: true, cell: (r) => callTime(r.at, now) },
    { key: "provider", head: "Provider", cell: (r) => GROUP_NAMES[r.provider] },
    { key: "endpoint", head: "Endpoint", mono: true, cell: (r) => r.path },
    { key: "status", head: "Status", mono: true, cell: (r) => statusText(r.status) },
    { key: "latency", head: "Latency", mono: true, align: "end", cell: (r) => `${r.latencyMs} ms` },
  ];
  return (
    <>
      <Table columns={columns} rows={rows.slice(0, shown)} rowKey={(r) => `${r.provider}:${r.endpoint}`} caption="Call log" testId="s17-log-table" />
      {rows.length > shown ? (
        <button type="button" className="s17-more os-t-label" onClick={() => setShown((n) => n + PAGE)} data-testid="s17-log-more">
          Show {PAGE} more
        </button>
      ) : null}
    </>
  );
}

function CallLog({ calls, now }: { calls: readonly CallLogEntry[]; now: UnixMs }): ReactElement {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    void navigator.clipboard?.writeText(logText(calls)).then(() => setCopied(true));
  };
  return (
    <section className="s17-log" data-testid="s17-log">
      <div className="s17-log__head">
        <button type="button" className="s17-log__toggle os-t-heading" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="s17-log-toggle">
          <Glyph name={open ? "down" : "right"} />
          Call log
          <span className="os-t-mono-small os-faint">{`${calls.length} calls`}</span>
        </button>
        <span className="s17-log__copy">
          {copied ? (
            <span className="os-t-mono-small os-faint" role="status">
              Copied
            </span>
          ) : null}
          <IconButton glyph="copy" label="Copy" onClick={copy} data-testid="s17-log-copy" disabled={calls.length === 0} />
        </span>
      </div>
      {open ? <LogTable calls={calls} now={now} /> : null}
    </section>
  );
}

function ErrorBlock({ onRetry, error }: { onRetry: () => void; error?: unknown }): ReactElement {
  return (
    <div className="s17-state s17-state--error" role="alert" data-testid="s17-error">
      <p className="os-t-body"><ReadErrorText error={error} fallback="Could not read the call list." /></p>
      <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={onRetry} data-testid="s17-error-retry">
        Try again
      </button>
    </div>
  );
}

/** True while `value` is true and for `ms` after it turns false, so an exit animation has its content. */
function useRetained(value: boolean, ms: number): boolean {
  const [kept, setKept] = useState(value);
  useEffect(() => {
    if (value) {
      setKept(true);
      return undefined;
    }
    const t = setTimeout(() => setKept(false), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return value || kept;
}

/** The content of the drawer, read for itself: the server's call list, the browser's own readings. */
export function DataSourcesPanel({ multisig, onClose }: { multisig: string; onClose?: () => void }): ReactElement {
  const now = useNow();
  const calls = useCallLog();
  const balances = useBalances({ multisig });
  const held = useMemo(() => (balances.data ? heldAssets(balances.data) : []), [balances.data]);
  const mints = useMemo(() => held.slice(0, MAX_MINTS).map((h) => h.mint), [held]);
  const prices = usePrices({ mints }, { enabled: mints.length > 0 });
  const { readEndpoint } = useSettings();

  const readings = useMemo(() => Object.values(prices.data ?? {}), [prices.data]);
  const list = calls.data ?? [];
  // The squadron read has not landed: its endpoint shows the failure, never a live answer.
  const rpcWait = balances.data ? null : readWait(balances);
  // Only an endpoint that refused or did not answer is shown down; endpoints that answered differently are not.
  const rpcFailed = rpcWait?.failed ? (rateLimit(rpcWait.error) ? 429 : isRpcFailure(rpcWait.error) ? 0 : undefined) : undefined;
  const model = useMemo(
    () => groups(list, {
      readings,
      rpc: balances.data ? { url: readEndpoint, observedAt: balances.dataUpdatedAt }
        : rpcFailed !== undefined ? { url: readEndpoint, observedAt: now, failed: rpcFailed } : null,
    }, now),
    [list, readings, balances.data, readEndpoint, now, rpcFailed],
  );

  const reading = calls.isFetching || prices.isFetching || balances.isFetching;
  const refresh = () => {
    void calls.refetch();
    void balances.refetch();
    if (mints.length > 0) void prices.refetch();
  };
  const readAt = calls.dataUpdatedAt > 0 ? calls.dataUpdatedAt : null;

  return (
    <div className="s17" data-testid="s17" aria-busy={calls.isPending || undefined}>
      <div className="s17-bar">
        <div className="s17-bar__title">
          <h2 className="os-t-heading">Data sources</h2>
          <span className="s17-read os-t-mono-small os-faint" data-testid="s17-read">
            {readAt !== null ? `Read\u00a0${clockSeconds(readAt)}` : "\u00a0"}
          </span>
        </div>
        <button type="button" className={reading ? "os-iconbtn s17-refresh is-reading" : "os-iconbtn s17-refresh"} aria-label="Refresh" onClick={refresh} data-testid="s17-refresh">
          <RefreshGlyph />
        </button>
        {onClose ? <IconButton glyph="close" label="Close" onClick={onClose} className="s17-close" data-testid="s17-close" /> : null}
      </div>
      {calls.isError && !calls.data ? (
        <ErrorBlock onRetry={refresh} error={calls.error} />
      ) : calls.isPending ? (
        <div className="s17-skeleton" aria-hidden="true" data-testid="s17-loading">
          {["cmc", "coingecko"].map((id) => (
            <section key={id} className="s17-group s16-sk">
              <header className="s17-group__head">
                <h3 className="os-t-heading">CoinMarketCap</h3>
                <span className="s17-status os-t-label">Live</span>
              </header>
              <ul className="s17-rows">
                {[0, 1].map((i) => (
                  <li key={i} className="s17-row">
                    <span className="s17-path os-t-mono">/v2/cryptocurrency/quotes/latest</span>
                    <span className="s17-meta">
                      <span className="s17-time os-t-mono-small">Last live call 00:00:00 0 s</span>
                      <span className="s17-code os-t-mono-small">OK 200</span>
                      <span className="s17-lat os-t-mono-small">0 ms</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <>
          {calls.isError ? <ErrorBlock onRetry={refresh} error={calls.error} /> : null}
          {model.map((g) => (
            <Group key={g.id} group={g} now={now} />
          ))}
          <CallLog calls={list} now={now} />
        </>
      )}
    </div>
  );
}

/** The drawer: right edge on desktop, bottom sheet on a phone. */
export function DataSources({ open, onClose, multisig }: { open: boolean; onClose: () => void; multisig: string }): ReactElement {
  const mounted = useRetained(open, EXIT_MS);
  return (
    <Sheet open={open} onClose={onClose} label="Data sources" testId="s17-drawer">
      {mounted ? <DataSourcesPanel multisig={multisig} onClose={onClose} /> : null}
    </Sheet>
  );
}
