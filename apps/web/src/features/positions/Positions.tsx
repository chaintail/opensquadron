/**
 * S19 Positions (docs/design/screens/cut1/S19-positions.md).
 *
 * Per venue with a position: margin equity, unrealised PnL, gross notional and leverage, then one row
 * (desktop) or card (phone) per position with its health bar, owner vault and settlement state.
 * "Close" writes a `perp.close` proposal: built by the venue adapter, decoded again on this device,
 * shown in a sheet, created and approved with a hold. Watching an address hides "Close".
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { Exact, PerpPosition, SquadronSnapshot, VenueId } from "@opensquadron/contracts";
import {
  Button, Gauge, Glyph, HoldToConfirm, KeyText, KitStyles, LiveValue, Money, NothingToSign, SectionHead, SettlementChip, Sheet, SourceChip, Tag, ToneTag,
} from "@opensquadron/ui-web";
import { useWallet } from "@solana/wallet-adapter-react";
import { IdentityControl, Link, explorerUrl, navigate, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { usePositions, useProposals, useSquadron, useVenueMarkets, useVenueStatus } from "../../data/api/index.ts";
import { CloseError, closeFailure } from "./close.ts";
import type { CloseDraft, CloseFailure, ClosePort, ClosePortDeps, PendingClose } from "./close.ts";
import { buildVenues, closePathOpen, VENUE_NAMES } from "./model.ts";
import type { Metric, RowView, VenueView } from "./model.ts";
import { positionsCss } from "./styles.ts";

/** A venue mark older than this reads "old" on its source chip. */
const MARK_FRESH_MS = 60_000;

export type LoadPort = () => Promise<{ createClosePort(deps: ClosePortDeps): ClosePort }>;

// ---- small parts ----

function Styles() {
  return (
    <>
      <KitStyles />
      <style href="opensquadron-s19" precedence="default">{positionsCss}</style>
    </>
  );
}

const WIDE = "(min-width: 900px)";
function subscribeWide(cb: () => void) {
  const m = window.matchMedia(WIDE);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
}
/** One layout in the document at a time, so every test id is unique. */
function useWide(): boolean {
  return useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => true);
}

/** Ticks once a second for the source chip's age. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function SourceAge({ reading }: { reading: NonNullable<VenueView["markReading"]> }) {
  const now = useNow();
  return <SourceChip reading={reading} now={now} freshMs={MARK_FRESH_MS} />;
}

/** "—" in the muted colour for a value that does not exist yet. */
function Dash() {
  return <span className="s19-dash">—</span>;
}

function V({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={className ? `s19-v ${className}` : "s19-v"}>{children}</span>;
}

function ExternalGlyph() {
  // Bridged until the kit's glyph set has "external" (change request in README.md).
  return (
    <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M13.5 4.5h6v6M19.5 4.5 11 13M17.5 13.5v4.4a1.6 1.6 0 0 1-1.6 1.6H6.1a1.6 1.6 0 0 1-1.6-1.6V8.1a1.6 1.6 0 0 1 1.6-1.6h4.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ExplorerLink({ row }: { row: RowView }) {
  const { settings } = useSettings();
  return (
    <a className="os-iconbtn" href={explorerUrl(settings, "address", row.account)} target="_blank" rel="noreferrer" aria-label="Open on explorer" title="Open on explorer" data-testid={`s19-explorer-${row.account}`}>
      <ExternalGlyph />
    </a>
  );
}

function carryClass(row: RowView): string | undefined {
  return row.carrySign > 0 ? "s19-up" : row.carrySign < 0 ? "s19-down" : undefined;
}

// ---- close ----

type CloseState =
  | { account: string; phase: "building" }
  | { account: string; phase: "failed"; failure: CloseFailure }
  | { account: string; phase: "ready" | "submitting"; draft: CloseDraft; attempt: number }
  | { account: string; phase: "submitFailed"; draft: CloseDraft; attempt: number; failure: CloseFailure };

/** What stands in place of the hold after a close stopped: a Stop for endpoints and refusals. */
function FailureNote({ failure, testId }: { failure: CloseFailure; testId: string }) {
  if (failure.kind === "endpoints") return <NothingToSign reason="endpoints" testId={testId} />;
  if (failure.kind === "refused") {
    return (
      <div className="os-block" role="alert" data-testid={testId}>
        <Glyph name="x" />
        <span>{failure.message} Nothing to sign.</span>
      </div>
    );
  }
  if (failure.kind === "cancelled") return null;
  return (
    <span className="s19-fail" role="alert" data-testid={testId}>
      <ToneTag tone="stop">Failed</ToneTag>
      <span className="os-t-caption s19-fail__why">{failure.message}</span>
    </span>
  );
}

interface CloseApi {
  state: CloseState | null;
  /** Null when watching an address or when no close source is loaded. */
  start: ((row: RowView) => void) | null;
  /** The loading skeleton: hold the button's place, inert. */
  skeleton?: boolean;
}

function CloseControl({ row, api, wide }: { row: RowView; api: CloseApi; wide: boolean }) {
  if (api.skeleton && row.canClose) return <Button small={wide} wide={!wide} disabled tabIndex={-1} className="s19-v">Close</Button>;
  if (!row.canClose || !api.start) return null;
  const s = api.state?.account === row.account ? api.state : null;
  const start = api.start;
  if (s?.phase === "failed") {
    return (
      <span className="s19-failed">
        <FailureNote failure={s.failure} testId={`s19-close-${row.account}-failure`} />
        <Button small={wide} wide={!wide} onClick={() => start(row)} testId={`s19-close-${row.account}`}>
          Try again
        </Button>
      </span>
    );
  }
  return (
    <Button small={wide} wide={!wide} onClick={() => start(row)} aria-busy={s?.phase === "building" || undefined} disabled={s?.phase === "building"} testId={`s19-close-${row.account}`}>
      Close
    </Button>
  );
}

function CloseSheet({
  api,
  onDismiss,
  onConfirm,
  onWatch,
}: {
  api: CloseApi;
  onDismiss: () => void;
  onConfirm: (draft: CloseDraft) => void;
  onWatch: (pending: PendingClose) => void;
}) {
  const { identity, canSign } = useIdentity();
  const s = api.state && "draft" in api.state ? api.state : null;
  const words = s ? s.draft.words : null;
  const undecided = s?.phase === "submitFailed" && s.failure.kind === "undecided" ? s.failure.pending : null;
  return (
    <Sheet open={s !== null} onClose={onDismiss} dismissible={s?.phase !== "submitting"} label="Close" title="Close" heading={words?.title} testId="s19-close-sheet">
      {s && words ? (
        <div className="s19-sheet" data-kind={s.draft.close.kind} data-account={s.draft.close.account}>
          <ul className="os-t-body">
            {words.lines.filter((l) => l.trim() !== "").map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <span className="os-tags">
            <Tag id="notSimulated" />
            <Tag id="fillByKeeper" />
          </span>
          {s.phase === "submitFailed" ? <FailureNote failure={s.failure} testId="s19-close-failure" /> : null}
          {undecided ? (
            <Button wide onClick={() => onWatch(undecided)} testId="s19-close-retry">
              Try again
            </Button>
          ) : s.phase === "submitFailed" && s.failure.kind !== "error" ? null : canSign ? (
            <HoldToConfirm key={s.attempt} verb="approve" object={`proposal ${s.draft.env.transactionIndex}`} onConfirm={() => onConfirm(s.draft)} disabled={s.phase === "submitting"} testId="s19-close-hold" />
          ) : identity.mode === "none" ? (
            <IdentityControl />
          ) : null}
        </div>
      ) : null}
    </Sheet>
  );
}

// ---- venue section ----

function MetricCell({ m, venue }: { m: Metric; venue: VenueId }) {
  const id = m.label === "Margin equity" ? `s19-equity-${venue}` : m.label === "Unrealised PnL" ? `s19-pnl-${venue}` : undefined;
  const value =
    m.exact === null ? <Dash /> : m.signed ? <LiveValue value={m.exact}>{m.value}</LiveValue> : m.value;
  const tone = m.signed && m.exact !== null ? (m.value.startsWith("+") ? "s19-up" : m.value.startsWith("−") ? "s19-down" : undefined) : undefined;
  return (
    <div className="os-card s19-metric" data-testid={id}>
      <dt className="os-t-placard">{m.label}</dt>
      <dd className="os-t-figure">
        <V className={tone}>{value}</V>
      </dd>
      <dd className="os-t-caption s19-cap">{m.caption ? <V>{m.caption}</V> : " "}</dd>
    </div>
  );
}

function Health({ row, full }: { row: RowView; full?: boolean }) {
  if (row.healthPct === null || row.healthTone === null || row.healthText === null) return <Dash />;
  return (
    <span className={full ? undefined : "s19-health"}>
      <Gauge value={row.healthPct} tone={row.healthTone} text={row.healthText} label={`Health ${row.healthText}`} testId={`s19-row-${row.account}-health`} />
    </span>
  );
}

function Owner({ row }: { row: RowView }) {
  return (
    <>
      {row.ownerLabel ? <V>{row.ownerLabel}</V> : null}
      <small>
        <KeyText value={row.owner} />
      </small>
    </>
  );
}

function TableRow({ row, api }: { row: RowView; api: CloseApi }) {
  const val = (s: string | null, live?: Exact | null) => (s === null ? <Dash /> : live ? <LiveValue value={live}>{s}</LiveValue> : <V>{s}</V>);
  return (
    <tr data-testid={`s19-row-${row.account}`}>
      <td>
        <span className="s19-mkt">
          <b className="s19-v">{row.market}</b>
          <ToneTag tone="ink" glyph={null}>{row.side}</ToneTag>
        </span>
      </td>
      <td className="os-end">{val(row.size)}</td>
      <td className="os-end">{val(row.notional)}</td>
      <td className="os-end">{val(row.entry)}</td>
      <td className="os-end">{val(row.mark, row.markExact)}</td>
      <td className="os-end">
        {val(row.liquidation)}
        {row.liquidationDistance ? <small>{row.liquidationDistance}</small> : null}
      </td>
      <td className="os-end">
        {row.carryPct === null ? (
          <Dash />
        ) : (
          <>
            <V className={carryClass(row)}>{row.carryPct}</V>
            <small>yearly</small>
          </>
        )}
      </td>
      <td>
        <Health row={row} />
      </td>
      <td data-testid={`s19-row-${row.account}-owner`}>
        <Owner row={row} />
      </td>
      <td>
        <SettlementChip settlement={row.settlement} testId={`s19-row-${row.account}-state`} />
      </td>
      <td>
        <span className="s19-acts">
          <CloseControl row={row} api={api} wide />
          <ExplorerLink row={row} />
        </span>
      </td>
    </tr>
  );
}

function Card({ row, api }: { row: RowView; api: CloseApi }) {
  const fact = (label: string, value: string | null, extra?: ReactNode, cls?: string) => (
    <div>
      <dt className="os-t-placard">{label}</dt>
      <dd className="os-t-mono">
        {value === null ? <Dash /> : <V className={cls}>{value}</V>}
        {extra}
      </dd>
    </div>
  );
  return (
    <article className="os-card s19-card" data-testid={`s19-row-${row.account}`} aria-label={`${row.market} ${row.side}`}>
      <div className="s19-card__top">
        <span className="s19-card__mkt">
          <span className="os-t-placard s19-v">{row.market}</span>
          <span>
            <ToneTag tone="ink" glyph={null}>{row.side}</ToneTag>
          </span>
        </span>
        <span className="s19-card__end">
          <span className="os-t-heading">
            <V>{row.notional}</V>
          </span>
          <SettlementChip settlement={row.settlement} testId={`s19-row-${row.account}-state`} />
        </span>
      </div>
      <dl className="s19-facts">
        {fact("Entry", row.entry)}
        {fact("Mark", row.mark)}
        {fact("Liquidation", row.liquidation, row.liquidationDistance ? <small className="os-t-mono-small">{row.liquidationDistance}</small> : null)}
        {fact("Size", row.size)}
        {fact("Carry", row.carryPct, row.carryPct ? <small className="os-t-mono-small">yearly</small> : null, carryClass(row))}
        {fact("PnL", row.pnl, null, row.pnlExact === null ? undefined : row.pnl?.startsWith("+") ? "s19-up" : undefined)}
      </dl>
      {row.healthPct !== null ? <Health row={row} full /> : null}
      <div className="s19-owner os-t-body" data-testid={`s19-row-${row.account}-owner`}>
        <span>
          Owner <V>{row.ownerLabel ?? ""}</V>
        </span>
        <span className="s19-acts">
          <KeyText value={row.owner} />
          <ExplorerLink row={row} />
        </span>
      </div>
      <CloseControl row={row} api={api} wide={false} />
    </article>
  );
}

function VenueSection({ view, api, wide }: { view: VenueView; api: CloseApi; wide: boolean }) {
  const titleId = `s19-h-${view.venue}`;
  return (
    <section className="s19-venue" data-testid={`s19-venue-${view.venue}`} aria-labelledby={titleId}>
      <SectionHead
        title={view.name}
        id={titleId}
        action={
          <>
            {view.markReading ? <SourceAge reading={view.markReading} /> : null}
            {view.experimental ? <Tag id="experimental" /> : null}
            <ToneTag tone="ink" glyph={null}>Perpetual</ToneTag>
          </>
        }
      />
      <dl className="s19-metrics">
        {view.metrics.map((m) => (
          <MetricCell key={m.label} m={m} venue={view.venue} />
        ))}
      </dl>
      {wide ? (
        <div className="os-card s19-table">
          <div className="os-table-wrap" role="region" aria-labelledby={titleId} tabIndex={0}>
            <table className="os-table">
              <thead>
                <tr>
                  <th scope="col">Market</th>
                  <th scope="col" className="os-end">Size</th>
                  <th scope="col" className="os-end">Notional</th>
                  <th scope="col" className="os-end">Entry</th>
                  <th scope="col" className="os-end">Mark</th>
                  <th scope="col" className="os-end">Liquidation</th>
                  <th scope="col" className="os-end">Carry</th>
                  <th scope="col">Health</th>
                  <th scope="col">Owner</th>
                  <th scope="col">State</th>
                  <th scope="col">
                    <span className="os-sr">Close</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((r) => (
                  <TableRow key={r.account} row={r} api={api} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="s19-cards">
          {view.rows.map((r) => (
            <Card key={r.account} row={r} api={api} />
          ))}
        </div>
      )}
    </section>
  );
}

// ---- states ----

/** The final layout with stand-in values: the same components, values drawn as bars. */
const STAND_IN: PerpPosition = {
  venue: "jupiter", symbol: "SOL", side: "short", account: "11111111111111111111111111111111", owner: "11111111111111111111111111111111",
  sizeBase: "1", notionalUsd: "100", entryPrice: "100", markPrice: "100", collateralUsd: "100", unrealizedPnlUsd: "0",
  liquidationPrice: "100", leverage: "1", health: "1",
};

function Skeleton({ wide }: { wide: boolean }) {
  const view = buildVenues({ positions: [STAND_IN], markets: [], snapshot: null, proposals: [], closable: () => true })[0]!;
  return (
    <div className="s19-skel" aria-hidden="true" inert>
      <VenueSection view={{ ...view, markReading: null }} api={{ state: null, start: null, skeleton: true }} wide={wide} />
    </div>
  );
}

function ErrorNote({ error, onRetry, retrying }: { error: Error; onRetry: () => void; retrying: boolean }) {
  const lower = error.message.toLowerCase();
  const venue = lower.includes("percolator") ? VENUE_NAMES.percolator : lower.includes("phoenix") ? VENUE_NAMES.phoenix : VENUE_NAMES.jupiter;
  return (
    <div className="os-card s19-note s19-note--stop" role="alert" data-testid="s19-error">
      <p className="os-t-body">Could not read positions from {venue}.</p>
      <Button onClick={onRetry} disabled={retrying} aria-busy={retrying || undefined}>
        Try again
      </Button>
    </div>
  );
}

function Empty({ multisig }: { multisig: string }) {
  return (
    <div className="os-card s19-note" data-testid="s19-empty">
      <h2 className="os-t-heading">No open positions</h2>
      <p className="os-t-body">Hedges you open from the planner show here.</p>
      <Link to={`/s/${multisig}/hedge`} className="os-btn os-btn--secondary">
        Hedge planner
      </Link>
    </div>
  );
}

// ---- screen ----

export function Positions({ loadPort }: { loadPort: LoadPort }) {
  const multisig = useParams().multisig ?? "";
  const wide = useWide();
  const { identity, canSign } = useIdentity();
  const { pair } = useSettings();
  const wallet = useWallet();
  const squadron = useSquadron({ multisig });
  const positions = usePositions({ multisig });
  const proposals = useProposals({ multisig });
  const markets = useVenueMarkets({});
  const jupiter = useVenueStatus({ venue: "jupiter" });
  const percolator = useVenueStatus({ venue: "percolator" });
  const phoenix = useVenueStatus({ venue: "phoenix" });

  const [portModule, setPortModule] = useState<Awaited<ReturnType<LoadPort>> | null>(null);
  useEffect(() => {
    let live = true;
    loadPort().then((m) => live && setPortModule(m));
    return () => {
      live = false;
    };
  }, [loadPort]);
  const signTransaction = canSign ? wallet.signTransaction : undefined;
  const port = useMemo(
    () => portModule?.createClosePort({ pair: pair.ok ? { ok: true, pair: pair.pair } : { ok: false }, signTransaction: signTransaction as ClosePortDeps["signTransaction"] }) ?? null,
    [portModule, pair, signTransaction],
  );

  const status = { jupiter: jupiter.data, percolator: percolator.data, phoenix: phoenix.data };
  const venues = useMemo(
    () =>
      positions.data
        ? buildVenues({
            positions: positions.data,
            markets: markets.data ?? [],
            snapshot: squadron.data ?? null,
            proposals: proposals.data ?? [],
            closable: (v) => (port?.venues.includes(v) ?? false) && closePathOpen(status[v]),
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [positions.data, markets.data, squadron.data, proposals.data, port, jupiter.data, percolator.data, phoenix.data],
  );

  const [close, setClose] = useState<CloseState | null>(null);
  const [pendingByAccount, setPendingByAccount] = useState<Record<string, PendingClose>>({});
  const submitAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { submitAbort.current?.abort(); }, []);
  const clearPending = useCallback((account: string) => {
    setPendingByAccount((prev) => {
      if (!(account in prev)) return prev;
      const next = { ...prev };
      delete next[account];
      return next;
    });
  }, []);
  const snapshot: SquadronSnapshot | undefined = squadron.data;
  const watchPending = useCallback(
    (pending: PendingClose) => {
      if (!port?.watchPending) return;
      const account = pending.draft.position.account;
      submitAbort.current?.abort();
      const abort = new AbortController();
      submitAbort.current = abort;
      setClose((s) => ({
        account,
        phase: "submitting",
        draft: pending.draft,
        attempt: s && "attempt" in s ? s.attempt : 0,
      }));
      port.watchPending(pending, abort.signal).then(
        ({ index }) => {
          if (abort.signal.aborted) return;
          clearPending(account);
          setClose(null);
          navigate(`/s/${pending.draft.env.multisig}/proposals/${index}`);
        },
        (e: unknown) => {
          if (abort.signal.aborted) return;
          const failure = closeFailure(e);
          if (failure.kind === "cancelled") return;
          if (failure.kind === "undecided") {
            setPendingByAccount((prev) => ({ ...prev, [account]: failure.pending }));
          } else {
            clearPending(account);
          }
          setClose((s) => (s && "draft" in s ? { ...s, phase: "submitFailed", attempt: s.attempt + 1, failure } : s));
        },
      );
    },
    [port, clearPending],
  );
  const start = useCallback(
    (row: RowView) => {
      if (!port || !snapshot) return;
      const existing = pendingByAccount[row.account];
      if (existing && port.watchPending) {
        watchPending(existing);
        return;
      }
      setClose({ account: row.account, phase: "building" });
      port.build(row.position, snapshot).then(
        (draft) => setClose({ account: row.account, phase: "ready", draft, attempt: 0 }),
        (e: unknown) => setClose({ account: row.account, phase: "failed", failure: closeFailure(e) }),
      );
    },
    [port, snapshot, pendingByAccount, watchPending],
  );
  const confirm = useCallback(
    (draft: CloseDraft) => {
      if (!port || identity.mode !== "wallet") return;
      const account = draft.position.account;
      submitAbort.current?.abort();
      const abort = new AbortController();
      submitAbort.current = abort;
      let signedPending: PendingClose | null = null;
      setClose((s) => (s && "draft" in s ? { ...s, phase: "submitting" } : s));
      port.submit(draft, identity.key, {
        signal: abort.signal,
        onSigned: (pending) => {
          signedPending = pending;
          setPendingByAccount((prev) => ({ ...prev, [account]: pending }));
        },
      }).then(
        ({ index }) => {
          if (abort.signal.aborted) return;
          clearPending(account);
          setClose(null);
          navigate(`/s/${draft.env.multisig}/proposals/${index}`);
        },
        (e: unknown) => {
          if (abort.signal.aborted) return;
          const failure = closeFailure(e);
          if (failure.kind === "cancelled") return;
          const resolved: CloseFailure =
            failure.kind === "undecided" ? failure
            : signedPending && !(e instanceof CloseError)
              ? { kind: "undecided", pending: signedPending, message: failure.kind === "error" ? failure.message : "Could not confirm this transaction on both endpoints yet. Check status before trying again." }
              : failure;
          if (resolved.kind === "undecided") {
            setPendingByAccount((prev) => ({ ...prev, [account]: resolved.pending }));
          } else {
            clearPending(account);
          }
          setClose((s) => (s && "draft" in s ? { ...s, phase: "submitFailed", attempt: s.attempt + 1, failure: resolved } : s));
        },
      );
    },
    [port, identity, clearPending],
  );
  const dismiss = useCallback(() => {
    submitAbort.current?.abort();
    setClose(null);
  }, []);
  const api: CloseApi = { state: close, start: identity.mode === "watch" || !port || !snapshot ? null : start };

  let body: ReactNode;
  if (positions.isPending) body = <Skeleton wide={wide} />;
  else if (positions.isError && !venues) body = <ErrorNote error={positions.error} onRetry={() => void positions.refetch()} retrying={positions.isFetching} />;
  else if (venues && venues.length === 0) body = <Empty multisig={multisig} />;
  else
    body = (
      <>
        {positions.isError ? <ErrorNote error={positions.error} onRetry={() => void positions.refetch()} retrying={positions.isFetching} /> : null}
        {venues?.map((v) => (
          <VenueSection key={v.venue} view={v} api={api} wide={wide} />
        ))}
      </>
    );

  return (
    <div className="s19" data-testid="s19" aria-busy={positions.isPending || undefined}>
      <Styles />
      <header className="s19-head">
        <h1 className="os-t-title">Positions</h1>
        <p className="os-t-body os-muted">Positions the vaults hold at perps venues.</p>
      </header>
      {body}
      <CloseSheet api={api} onDismiss={dismiss} onConfirm={confirm} onWatch={watchPending} />
    </div>
  );
}
