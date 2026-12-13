/**
 * S19 Positions (docs/design/screens/cut1/S19-positions.md).
 *
 * Per venue with a position: margin equity, unrealised PnL, gross notional and leverage, then one row
 * (desktop) or card (phone) per position with its health bar, owner vault and settlement state.
 * "Close" writes a `perp.close` proposal: built by the venue adapter, decoded again on this device,
 * shown in a sheet and created with a hold. Approval and execution stay separate.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { Exact, PerpPosition, VenueId } from "@opensquadron/contracts";
import {
  Button, DESKTOP, EmptyState, Gauge, Glyph, KeyText, KitStyles, LiveValue, Money, NothingToSign, SettlementChip, Sheet, SourceChip, Tag, ToneTag,
} from "@opensquadron/ui-web";
import { useWallet } from "@solana/wallet-adapter-react";
import { captureReviewSigner } from "../../app/reviewSigner.ts";
import { IdentityControl, Link, ReadErrorText, explorerUrl, isRpcFailure, readFailure, useIdentity, useLocation, useParams, useSettings } from "../../app/index.ts";
import { useVenueAccounts, useDecisionProposals, useProposals, useSquadron, useVenueMarkets, useVenueStatus } from "../../data/api/index.ts";
import { IdleMargin, PhoenixUnavailable, usePhoenixAccounts } from "./PhoenixAccounts.tsx";
import { ReturnMargin } from "./ReturnMargin.tsx";
import { compare, divide } from "@opensquadron/risk";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { ProposalNotice, useReceipt } from "../hedge/Outcome.tsx";
import type { Receipt } from "../hedge/engine/receipt.ts";
import { currentSuggestion, INVALID_SUGGESTION, perpSuggestion } from "../hedge/perpDraft.ts";
import { findFullClose, matchesFullClose } from "./draft.ts";
import { closeFailure, CLOSE_SLIPPAGE_BPS } from "./close.ts";
import type { CloseDraft, CloseFailure, ClosePort, ClosePortDeps } from "./close.ts";
import { buildVenues, closePathOpen, MARK_FRESH_MS, positionKey, VENUE_NAMES } from "./model.ts";
import type { Metric, RowView, VenueView } from "./model.ts";
import { positionsCss } from "./styles.ts";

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

const WIDE = DESKTOP;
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
  return Math.max(now, Date.now());
}

/** "—" in the muted colour for a value that does not exist yet. */
function Dash() {
  return <span className="s19-dash">—</span>;
}

function V({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={className ? `s19-v ${className}` : "s19-v"}>{children}</span>;
}

function ExplorerLink({ row, inline }: { row: RowView; inline?: boolean }) {
  const { settings } = useSettings();
  if (inline) {
    return (
      <a className="s19-extlink" href={explorerUrl(settings, "address", row.account)} target="_blank" rel="noreferrer" aria-label="Open on explorer" title="Open on explorer" data-testid={`s19-explorer-${row.account}`}>
        Explorer
        <Glyph name="external" />
      </a>
    );
  }
  return (
    <a className="os-iconbtn" href={explorerUrl(settings, "address", row.account)} target="_blank" rel="noreferrer" aria-label="Open on explorer" title="Open on explorer" data-testid={`s19-explorer-${row.account}`}>
      <Glyph name="external" />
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
  canPropose?: boolean;
  multisig?: string;
  pending?: boolean;
  problem?: string | null;
  refresh?: () => void;
}

function CloseControl({ row, api, wide }: { row: RowView; api: CloseApi; wide: boolean }) {
  if (api.skeleton && row.canClose) return <Button tone="line" small={wide} wide={!wide} disabled tabIndex={-1} className="s19-v">Close</Button>;
  if (row.reviewIndex) return <Link className="s19-review" to={`/s/${api.multisig}/proposals/${row.reviewIndex}`}>
    Review #{row.reviewIndex}</Link>;
  if (!row.canClose || !api.start) return null;
  const s = api.state?.account === row.key ? api.state : null;
  const start = api.start;
  if (s?.phase === "failed") {
    return (
      <span className="s19-failed">
        <FailureNote failure={s.failure} testId={`s19-close-${row.account}-failure`} />
        <Button tone="line" small={wide} wide={!wide} disabled={api.pending} onClick={() => start(row)} testId={`s19-close-${row.account}`}>
          Try again
        </Button>
      </span>
    );
  }
  return (
    <Button tone="line" small={wide} wide={!wide}
      aria-label={`Close ${row.market} ${row.side.toLowerCase()} for ${row.ownerLabel ?? row.owner}`}
      onClick={api.state?.phase === "building" ? undefined : () => start(row)}
      aria-disabled={s?.phase === "building" || undefined}
      disabled={(api.state?.phase === "building" && s?.phase !== "building") || api.pending}
      testId={`s19-close-${row.account}`}>
      {s?.phase === "building" ? "Checking…" : "Close"}
    </Button>
  );
}

function CloseSheet({
  api,
  onDismiss,
  onConfirm,
}: {
  api: CloseApi;
  onDismiss: () => void;
  onConfirm: (draft: CloseDraft) => void;
}) {
  const { identity } = useIdentity();
  const s = api.state && "draft" in api.state ? api.state : null;
  const words = s ? s.draft.words : null;
  const p = s?.draft.position;
  return (
    <Sheet open={s !== null} onClose={onDismiss} dismissible={s?.phase !== "submitting" || api.pending}
      label="Review position close" title="Propose close" heading={words?.title}
      meta={s ? "#" + s.draft.env.transactionIndex : undefined} testId="s19-close-sheet">
      {s && p ? (
        <div className="s19-sheet" data-kind={s.draft.close.kind} data-account={s.draft.close.account}>
          <dl className="s19-detail os-t-body">
            <dt>Venue</dt><dd>{VENUE_NAMES[p.venue]}</dd>
            <dt>Market</dt><dd>{p.symbol}-PERP · {p.side}</dd>
            <dt>Vault {s.draft.env.vaultIndex}</dt><dd>{s.draft.env.vault}</dd>
            <dt>Position</dt><dd>{p.account}</dd>
            <dt>Size to close</dt><dd>{p.sizeBase} {p.symbol} · 100%</dd>
            <dt>Notional</dt><dd>{p.notionalUsd} USD</dd>
            <dt>{p.venue === "phoenix" ? "Shared collateral" : "Collateral"}</dt><dd>{p.collateralUsd} USD</dd>
            <dt>Mark</dt><dd>{p.markPrice} USD</dd>
            <dt>{p.side === "short" ? "Maximum price" : "Minimum price"}</dt><dd>{s.draft.close.limitPrice} USD</dd>
            <dt>Est. liquidation</dt><dd>{compare(p.liquidationPrice, "0") > 0 ? p.liquidationPrice + " USD" : "Unavailable"}</dd>
            <dt>Accrued fees</dt><dd>{p.accruedFeesUsd !== undefined ? p.accruedFeesUsd + " USD" : "Unavailable"}</dd>
            <dt>Est. close fee</dt><dd>{p.closeFeeUsd !== undefined ? p.closeFeeUsd + " USD" : "Unavailable"}</dd>
            <dt>Time lock</dt><dd>{s.draft.env.timeLockSec} s</dd>
            {identity.mode === "wallet" && <><dt>Proposer</dt><dd>{identity.key}</dd></>}
          </dl>
          <p className="os-t-body">
            {p.venue === "jupiter" ?
              "A Jupiter keeper handles the full position after execution. The size may change before execution. Check for a fill or refund." :
              "The Phoenix order can only reduce this position. Its collateral remains in the shared trading account."}
          </p>
          <p className="os-t-caption os-muted">The price limit allows up to {s.draft.maxSlippageBps} basis points of slippage. Fees can change. Your wallet pays proposal rent and fees. Approval and execution are separate. The position stays at risk until the close fills.</p>
          <span className="os-tags">
            <Tag id="notSimulated" />
            {p.venue === "jupiter" && <Tag id="fillByKeeper" />}
          </span>
          {api.problem ? <p role="alert">{api.problem}</p> :
            api.pending ? <p role="status">Checking the signed proposal. You can return later to check its status.</p> :
            s.phase === "submitFailed" ? <FailureNote failure={s.failure} testId="s19-close-failure" /> :
            api.canPropose ?
              <HoldCreate key={s.draft.env.transactionIndex} waitForSheet label={s.phase === "submitting" ? "Checking…" : "Hold to create"}
                accessible={`Hold to create close proposal ${s.draft.env.transactionIndex}`} onConfirm={() => onConfirm(s.draft)}
                disabled={s.phase === "submitting"} testId="s19-close-hold" /> :
              identity.mode === "none" ? <IdentityControl /> :
                <p className="os-t-body">A member wallet with permission to propose is required.</p>}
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
    <div className="s19-metric" data-testid={id}>
      <dt className="os-t-caption">{m.label}</dt>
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
      <Gauge value={divide(row.healthPct, "2", { places: 1, rounding: "floor" })} tone={row.healthTone} text={row.healthText} label={`Maintenance coverage ${row.healthText}`} testId={`s19-row-${row.account}-health`} />
    </span>
  );
}

function TableRow({ row, api }: { row: RowView; api: CloseApi }) {
  const val = (s: string | null, live?: Exact | null) => (s === null ? <Dash /> : live ? <LiveValue value={live}>{s}</LiveValue> : <V>{s}</V>);
  return (
    <tr data-testid={`s19-row-${row.account}`}>
      <td>
        <div className="s19-mkt">
          <span className="s19-mkt__top">
            <b className="s19-v">{row.market}</b>
            <ToneTag tone="muted" glyph={null}>{row.side}</ToneTag>
            <SettlementChip settlement={row.settlement} testId={`s19-row-${row.account}-state`} />
          </span>
          <span className="s19-mkt__owner" data-testid={`s19-row-${row.account}-owner`}>
            {row.ownerLabel ? <V>{row.ownerLabel}</V> : null}
            <KeyText value={row.owner} />
            <ExplorerLink row={row} inline />
          </span>
        </div>
      </td>
      <td className="os-end">{val(row.size)}
        <small>{val(row.notional)}</small>
      </td>
      <td className="os-end">{val(row.collateral)}
        <small>PnL {val(row.pnl)}</small>
        {row.exists && <small>Accrued {row.fees ? val(row.fees) : "unavailable"}</small>}
      </td>
      <td className="os-end">
        {val(row.entry)}
        {row.mark !== null ? <small>Mark {val(row.mark, row.markExact)}</small> : null}
      </td>
      <td className="os-end">
        {val(row.liquidation)}
        {row.liquidationDistance ? <small>{row.liquidationDistance}</small> : null}
        {row.exists && <small>Close fee {row.closeFee ? val(row.closeFee) : "unavailable"}</small>}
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
      <td className="os-end">
        <span className="s19-acts">
          <CloseControl row={row} api={api} wide />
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
            <ToneTag tone="muted" glyph={null}>{row.side}</ToneTag>
          </span>
        </span>
        <span className="s19-card__end">
          <span className="os-t-heading">
            <V>{row.notional}</V><small className="os-t-caption os-muted"> notional</small>
          </span>
          <SettlementChip settlement={row.settlement} testId={`s19-row-${row.account}-state`} />
        </span>
      </div>
      <dl className="s19-facts">
        {fact("Size", row.size)}
        {fact(row.venue === "phoenix" ? "Shared collateral" : "Collateral", row.collateral)}
        {fact("Entry", row.entry)}
        {fact("Mark", row.mark)}
        {fact("Liquidation", row.liquidation, row.liquidationDistance ? <small className="os-t-mono-small">{row.liquidationDistance}</small> : null)}
        {fact("Accrued fees", row.fees ?? (row.exists ? "Unavailable" : null))}
        {fact("Est. close fee", row.closeFee ?? (row.exists ? "Unavailable" : null))}
        {fact("Carry", row.carryPct, row.carryPct ? <small className="os-t-mono-small">yearly</small> : null, carryClass(row))}
        {fact("PnL", row.pnl, null, row.pnlExact === null ? undefined : row.pnl?.startsWith("+") ? "s19-up" : undefined)}
      </dl>
      {row.healthPct !== null ? <div className="s19-coverage"><span className="os-t-caption">Maintenance coverage</span><Health row={row} full /></div> : null}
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
  const noteId = view.valuationNote && !api.skeleton ? `s19-valuation-${view.venue}` : undefined;
  return (
    <section className="s19-venue" data-testid={`s19-venue-${view.venue}`} aria-labelledby={titleId}>
      <div className="s19-vh">
        <div className="s19-vh__title">
          <h2 id={titleId} className="os-t-heading s19-v">{view.name}</h2>
          {view.experimental ? <Tag id="experimental" /> : null}
          <ToneTag tone="muted" glyph={null}>Perpetual</ToneTag>
        </div>
        {view.markReading ? <SourceChip reading={view.markReading} now={Date.now()} freshMs={MARK_FRESH_MS} /> : null}
      </div>
      <dl className="s19-metrics" aria-describedby={noteId}>
        {view.metrics.map((m) => (
          <MetricCell key={m.label} m={m} venue={view.venue} />
        ))}
      </dl>
      {noteId && (
        <div className="s19-explain os-t-caption" id={noteId} data-testid={noteId}>
          <p>{view.valuationNote}</p>
          {view.rows.some(row => row.exists && row.mark === null) &&
            <Button tone="line" small onClick={api.refresh}>Refresh prices</Button>}
        </div>
      )}
      {wide ? (
        <div className="os-card s19-table">
          <div className="os-table-wrap" role="region" aria-labelledby={titleId} tabIndex={0}>
            <table className="os-table">
              <thead>
                <tr>
                  <th scope="col">Market</th>
                  <th scope="col" className="os-end">Size / value</th>
                  <th scope="col" className="os-end">Collateral</th>
                  <th scope="col" className="os-end">Entry</th>
                  <th scope="col" className="os-end">Liquidation</th>
                  <th scope="col" className="os-end">Carry</th>
                  <th scope="col">Coverage</th>
                  <th scope="col" className="os-end">
                    <span className="os-sr">Close</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((r) => (
                  <TableRow key={r.key} row={r} api={api} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="s19-cards">
          {view.rows.map((r) => (
            <Card key={r.key} row={r} api={api} />
          ))}
        </div>
      )}
      {view.rows.some(r => r.healthPct !== null) && <div className="s19-explain os-t-caption">
        <p>100% coverage meets the maintenance requirement. Below that, liquidation is possible. Carry is a variable annual rate.</p>
        {view.venue === "phoenix" && <p>All markets in the same Phoenix trader share collateral. Equity counts it once.</p>}
      </div>}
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

function ErrorNote({ error, onRetry, retrying, scheduled = false }: { error: unknown; onRetry: () => void; retrying: boolean; scheduled?: boolean }) {
  const lower = error instanceof Error ? error.message.toLowerCase() : "";
  const venue = lower.includes("percolator") ? VENUE_NAMES.percolator : lower.includes("phoenix") ? VENUE_NAMES.phoenix : VENUE_NAMES.jupiter;
  // A venue is named only when the venue failed; an RPC failure is not the venue's.
  const line = isRpcFailure(error) ? "Could not read positions from either endpoint." : `Could not read positions from ${venue}.`;
  return (
    <div className="os-card s19-note s19-note--stop" role="alert" data-testid="s19-error">
      <p className="os-t-body"><ReadErrorText error={error} retrying={scheduled} fallback={line} /></p>
      <Button onClick={onRetry} disabled={retrying} aria-busy={retrying || undefined}>
        Try again
      </Button>
    </div>
  );
}

function Empty({ multisig }: { multisig: string }) {
  return (
    <div className="os-card">
      <EmptyState
        title="No open positions"
        testId="s19-empty"
        action={
          <Link to={`/s/${multisig}/hedge`} className="os-btn os-btn--secondary">
            Hedge planner
          </Link>
        }
      >
        Hedges you open from the planner show here.
      </EmptyState>
    </div>
  );
}

// ---- screen ----

export function Positions({ loadPort }: { loadPort: LoadPort }) {
  const multisig = useParams().multisig ?? "";
  const location = useLocation();
  const handoff = Boolean(location.hash);
  const wide = useWide();
  const { identity, canSign } = useIdentity();
  const { pair, settings } = useSettings();
  const wallet = useWallet();
  const squadron = useSquadron({ multisig });
  const positions = useVenueAccounts({ multisig });
  // An unsettled request also needs the executed instruction that opened or closed it.
  const needsHistory = !!positions.data?.positions.some(p => p.pending && p.pending.state !== "filled");
  const decisions = useDecisionProposals({ multisig }, { enabled: !!positions.data?.positions.length && !needsHistory });
  const archive = useProposals({ multisig }, { enabled: needsHistory });
  const proposals = needsHistory ? archive : decisions;
  const markets = useVenueMarkets({});
  const jupiter = useVenueStatus({ venue: "jupiter" });
  const percolator = useVenueStatus({ venue: "percolator" });

  const [portModule, setPortModule] = useState<Awaited<ReturnType<LoadPort>> | null>(null);
  useEffect(() => {
    let live = true;
    loadPort().then((m) => live && setPortModule(m));
    return () => {
      live = false;
    };
  }, [loadPort]);
  const signTransaction = canSign && settings.network === "mainnet-beta" ? wallet.signTransaction : undefined;
  const port = useMemo(
    () => portModule?.createClosePort({ settings }) ?? null,
    [portModule, settings],
  );

  const now = useNow();
  const phoenix = usePhoenixAccounts(positions.data?.positions ?? [], now);
  const currentRead = [positions, markets, squadron, proposals].every(q => q.data !== undefined && !q.isError && !q.failureReason);
  const status = { jupiter: jupiter.isError || jupiter.failureReason ? undefined : jupiter.data,
    percolator: percolator.isError || percolator.failureReason ? undefined : percolator.data };
  const venues = useMemo(
    () =>
      positions.data
        ? buildVenues({
            now, positionsAt: positions.dataUpdatedAt, positions: positions.data.positions,
            markets: markets.data ?? [],
            snapshot: squadron.data ?? null,
            proposals: proposals.data ?? [],
            closable: (v, owner) => currentRead && (port?.venues.includes(v) ?? false) &&
              (v === "phoenix" ? phoenix.allowed(owner) : closePathOpen(status[v], v)),
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [now, positions.data, positions.dataUpdatedAt, markets.data, squadron.data, proposals.data, port,
      currentRead, status.jupiter, status.percolator, phoenix.checks],
  );

  const [close, setClose] = useState<CloseState | null>(null);
  const [returnOwner, setReturnOwner] = useState<string | null>(null);
  const receipt = useReceipt(multisig);
  const submitAbort = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const closeAttempt = useRef<{
    port: ClosePort;
    signer?: ReturnType<typeof captureReviewSigner>;
    saved?: Receipt;
  } | null>(null);
  const snapshot = squadron.data;
  const suggestion = handoff ? perpSuggestion(location.hash, multisig, "close", now) : null;
  const args = suggestion?.args;
  const vault = snapshot?.vaults.find(v => v.index === 0)?.address;
  const slippage = args?.maxSlippageBps ?? CLOSE_SLIPPAGE_BPS;
  const selected = args ? findFullClose(args, vault, venues?.flatMap(v => v.rows)) : null;
  const target = selected?.row;
  const accepts = (position: PerpPosition) => Boolean(args && vault && target && target.key === positionKey(position) &&
    matchesFullClose(args, vault, position));
  const creator = identity.mode === "wallet" ? identity.key : null;
  const adapter = wallet.wallet?.adapter;
  const eligible = Boolean(creator && pair.ok && signTransaction && wallet.connected && adapter?.publicKey?.toBase58() === creator &&
    snapshot?.members.some(m => m.key === creator && m.initiate));
  const invalidate = useCallback(() => {
    generation.current++;
    closeAttempt.current = null;
    submitAbort.current?.abort();
  }, []);
  const dismiss = useCallback(() => {
    invalidate();
    setClose(null);
  }, [invalidate]);
  useLayoutEffect(() => {
    setClose(null);
    return invalidate;
  }, [invalidate, multisig, creator, eligible, adapter, settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary,
    location.hash, location.pathname, location.search, suggestion?.expiresAt, target?.key, vault]);
  const reviewValid = useRef(false);
  useLayoutEffect(() => {
    const active = closeAttempt.current;
    if (active?.signer && !active.saved && !active.signer.current()) dismiss();
  });
  useLayoutEffect(() => {
    const current = venues?.flatMap(venue => venue.rows).find(row => row.key === close?.account);
    reviewValid.current = !!current?.canClose && (!close || !("draft" in close) ||
      current.owner === close.draft.position.owner && compare(current.position.sizeBase, close.draft.position.sizeBase) === 0);
    if ((close?.phase === "ready" || close?.phase === "building") && !reviewValid.current) dismiss();
  }, [venues, close, dismiss]);
  const start = (row: RowView) => {
    if (!port || !portModule || !snapshot || !row.canClose || close?.phase === "building" || !receipt.active() ||
        !currentSuggestion(location, multisig, "close") || (handoff && (!eligible || !accepts(row.position)))) return;
    const active: NonNullable<typeof closeAttempt.current> = { port };
    if (signTransaction) {
      active.signer = captureReviewSigner(signTransaction, () => closeAttempt.current === active);
      active.port = portModule.createClosePort({ settings, signTransaction: active.signer.signTransaction });
    }
    closeAttempt.current = active;
    if (active.signer && !active.signer.current()) {
      dismiss();
      return;
    }
    const mine = ++generation.current;
    setClose({ account: row.key, phase: "building" });
    active.port.build(row.position, snapshot, slippage).then(draft => {
      if (mine !== generation.current || (active.signer && !active.signer.current())) return;
      if (!currentSuggestion(location, multisig, "close") || draft.maxSlippageBps !== slippage ||
          (handoff && (draft.env.vaultIndex !== 0 || !accepts(draft.position)))) {
        throw new Error("The linked order no longer matches this position. Request a fresh draft.");
      }
      setClose({ account: row.key, phase: "ready", draft, attempt: mine });
    }).catch(error => {
      if (mine === generation.current) setClose({ account: row.key, phase: "failed", failure: closeFailure(error) });
    });
  };
  const confirm = async (draft: CloseDraft) => {
    const active = closeAttempt.current;
    const signer = active?.signer;
    if (!active || !signer?.current() || !creator || !eligible || !receipt.active() || !reviewValid.current ||
        close?.phase !== "ready" || close.draft !== draft || close.attempt !== generation.current ||
        !currentSuggestion(location, multisig, "close") || draft.maxSlippageBps !== slippage ||
        (handoff && !accepts(draft.position))) return;
    const account = positionKey(draft.position);
    const mine = ++generation.current;
    const abort = new AbortController();
    submitAbort.current = abort;
    setClose({ account, phase: "submitting", draft, attempt: mine });
    const current = () => Boolean(currentSuggestion(location, multisig, "close") && mine === generation.current &&
      adapter?.connected && adapter.publicKey?.toBase58() === creator &&
      (active.saved ? receipt.matches(active.saved) : signer.current() && reviewValid.current && receipt.active()));
    try {
      await receipt.lock(async () => {
        try {
          const result = await active.port.submit(draft, creator, {
            signal: abort.signal,
            ...(handoff ? { acceptsPosition: accepts } : {}),
            current,
            onSigned: ({ signature, lastValidBlockHeight }) => {
              const entry: Receipt = { signature, lastValidBlockHeight, index: draft.env.transactionIndex, step: "close",
                venue: draft.position.venue === "phoenix" ? "phoenix" : "jupiter" };
              receipt.save(entry);
              active.saved = entry;
            },
          });
          if (active.saved && current() && result.index === active.saved.index) receipt.settle(active.saved, true);
        } catch (error) {
          const signed = active.saved;
          if (!signed) throw error;
          if (!current()) return;
          const failure = closeFailure(error);
          if (failure.kind === "error" && failure.definitive) receipt.settle(signed, false);
          else receipt.note(signed, error);
        }
      });
    } catch (error) {
      if (mine === generation.current) setClose({ account, phase: "submitFailed", draft, attempt: mine, failure: closeFailure(error) });
      return;
    }
    if (mine === generation.current) {
      closeAttempt.current = null;
      setClose(null);
      void proposals.refetch();
      requestAnimationFrame(() => {
        if (mine === generation.current && receipt.current()) {
          document.querySelector('[data-testid="perps-result"]')?.scrollIntoView({ block: "center" });
        }
      });
    }
  };
  const refresh = () => {
    void positions.refetch();
    void markets.refetch();
    void squadron.refetch();
    if (positions.data?.positions.length) void proposals.refetch();
    if (positions.data?.positions.some(p => p.venue === "jupiter")) void jupiter.refetch();
    phoenix.refresh();
  };
  const api: CloseApi = {
    multisig, state: close, pending: receipt.blocked, problem: receipt.problem, canPropose: eligible,
    refresh,
    start: returnOwner || handoff || settings.network !== "mainnet-beta" || identity.mode === "watch" || !port || !snapshot || positions.isError ||
      proposals.isError || !proposals.data || squadron.isError ? null : start,
  };

  const draftStop = !suggestion ? INVALID_SUGGESTION :
    positions.isError || proposals.isError || squadron.isError || markets.isError ||
      (target?.venue === "jupiter" && jupiter.isError) || (target?.venue === "phoenix" && !phoenix.allowed(target.owner))
      ? "Refresh the unavailable readings before review." :
    selected?.reason ?? (!port || !proposals.data ? "Checking pending proposals…" :
      !eligible ? "Connect a member wallet with proposal permission on mainnet." :
      receipt.problem ?? (receipt.pending ? "Check the previous submission before reviewing this draft." : null));
  let body: ReactNode;
  const failure = readFailure(positions);
  if (positions.isPending && !failure.retrying) body = <Skeleton wide={wide} />;
  else if (failure.failed && !venues) body = <ErrorNote error={failure.error} onRetry={() => void positions.refetch()} retrying={positions.isFetching} scheduled={failure.retrying} />;
  else if (venues && venues.length === 0 && !failure.failed) body = <Empty multisig={multisig} />;
  else
    body = (
      <>
        {failure.failed ? <ErrorNote error={failure.error} onRetry={() => void positions.refetch()} retrying={positions.isFetching} scheduled={failure.retrying} /> : null}
        {venues?.map((v) => (
          <VenueSection key={v.venue} view={v} api={api} wide={wide} />
        ))}
      </>
    );

  return (
    <div className="s19" data-testid="s19" aria-busy={positions.isPending || undefined}>
      <Styles />
      {phoenix.readers}
      <header className="s19-head">
        <h1 className="os-t-title">Positions</h1>
        <p className="os-t-body os-muted">Track margin, liquidation risk and pending orders across vaults.</p>
      </header>
      <ProposalNotice multisig={multisig} receipt={receipt} source={settings.network === "mainnet-beta" ? port?.source ?? null : null}
        onConfirmed={() => void proposals.refetch()} />
      {positions.data?.idle.map(row => <IdleMargin key={row.owner} row={row} multisig={multisig} now={now}
        failed={failure.failed || !!positions.failureReason} refresh={refresh}>
        {!handoff && <ReturnMargin key={location.search} row={row} now={now}
          snapshot={squadron.isError || squadron.failureReason ? undefined : snapshot}
          creator={eligible ? creator : null} paired={pair.ok} receipt={receipt} source={port?.source}
          sign={signTransaction} connected={() =>
            !!creator && !!adapter?.connected && adapter.publicKey?.toBase58() === creator}
          busy={!!close && close.phase !== "failed" || !!returnOwner && returnOwner !== row.owner}
          engage={setReturnOwner} refresh={refresh} />}
      </IdleMargin>)}
      {phoenix.blocked.map(owner => <PhoenixUnavailable key={owner} owner={owner} multisig={multisig} check={phoenix.checks.get(owner)!}
        vault={snapshot?.vaults.find(v => v.address === owner)?.index} refresh={refresh} />)}
      {venues?.length && (squadron.isError || markets.isError || proposals.isError ||
        (jupiter.isError && venues.some(v => v.venue === "jupiter"))) ? (
        <div role="alert" className="os-card s19-note">
          <p>Some venue, permission or proposal details are unavailable. Refresh before closing.</p>
          <Button onClick={refresh}>Refresh details</Button>
        </div>
      ) : null}
      {handoff && <section className="os-card s19-note" aria-label="Draft terms" data-testid="close-draft">
        <h2 className="os-t-heading">Review close draft</h2>
        {args && suggestion && <>
          <p className="os-t-body">Anyone can create a draft link. Check the position and every amount before proposing a full close.</p>
          <dl className="s19-detail os-t-body">
            <dt>Requested close</dt><dd>{args.symbol} {args.side} · vault {args.vaultIndex ?? 0}</dd>
            <dt>Venue</dt><dd>{args.venue ? VENUE_NAMES[args.venue] : target ? VENUE_NAMES[target.venue] + " (matched)" : "Unspecified"}</dd>
            <dt>Requested notional</dt><dd>{args.notionalUsd} USD</dd>
            {args.collateralUsd !== undefined && <><dt>Current collateral requested</dt><dd>{args.collateralUsd} USD</dd></>}
            <dt>Max slippage</dt><dd>{slippage} bps{args.maxSlippageBps === undefined && " (default)"}</dd>
            {target && <>
              <dt>Position</dt><dd>{target.position.account}</dd>
              <dt>Full size</dt><dd>{target.position.sizeBase} {target.position.symbol}</dd>
            </>}
            <dt>Link expires in</dt><dd>{Math.ceil((suggestion.expiresAt - now) / 1000)} s</dd>
          </dl>
          <p className="os-t-caption">Signing proposes a full close. Approval and execution are separate. The position stays at risk until the order fills.</p>
        </>}
        {draftStop && <p role="status" className="os-t-body">{draftStop}</p>}
        {close?.phase === "failed" && <FailureNote failure={close.failure} testId="close-draft-failure" />}
        {args && <Button tone="primary" disabled={Boolean(draftStop || !target || (close && close.phase !== "failed"))}
          onClick={() => { if (target) start(target); }}>{close?.phase === "building" ? "Checking…" : "Review close"}</Button>}
        {args && draftStop && <Button onClick={api.refresh}>Refresh positions</Button>}
        <Link replace to={`/s/${multisig}/positions`}>Discard draft and view positions</Link>
      </section>}
      {body}
      <CloseSheet api={api} onDismiss={dismiss} onConfirm={draft => void confirm(draft)} />
    </div>
  );
}
