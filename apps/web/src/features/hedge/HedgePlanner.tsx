/** Size the SOL short from read-only projections. The device rebuilds and verifies every proposal. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useWallet } from "@solana/wallet-adapter-react";
import { captureReviewSigner } from "../../app/reviewSigner.ts";
import type { Exact, PerpMarket, SquadronSnapshot, VenueId, VenueStatus } from "@opensquadron/contracts";
import { compare, multiply } from "@opensquadron/risk";
import {
  Button, Glyph, KitStyles, LiveValue, MeterRows, MoneyDisplay, NothingToSign, NBSP, SectionHead, Sheet,
  SourceChip, Table, ToneTag, Tag, decimalParts, leverage as leverageText, percent, shareOf, tokenAmount, usd, MINUS,
} from "@opensquadron/ui-web";
import type { Column } from "@opensquadron/ui-web";
import { Link, useLocation, errorMessage, ReadErrorText, readWait, useIdentity, useParams, useSettings } from "../../app/index.ts";
import { currentSuggestion, exactOpenQuote, INVALID_SUGGESTION, openSuggestion, perpSuggestion } from "./perpDraft.ts";
import { REREADS, retryReadDelay } from "../../app/readError.ts";
import { useOverview, usePrices, useVenueMarkets, useVenueStatus } from "../../data/api/index.ts";
import { LiveDataError } from "../../data/live/errors.ts";
import { computePlan, leverageCeiling, liquidationOf, LIMITS, sameRequest, SCENARIO_MOVES, shownPlan, stepLeverage } from "./plan.ts";
import type { Plan, PlanInput } from "./plan.ts";
import {
  capText, carryText, DEFAULT_VENUE, feeText, marketFor, PLANNABLE, registrationRow, statusText, statusWord, VENUE_CAPABILITIES, VENUE_NAMES, VENUE_ORDER, VENUE_SHORT, venueRows,
} from "./venues.ts";
import type { VenueRow } from "./venues.ts";
import { ratioText, W } from "./words.ts";
import { hedgeCss } from "./styles.ts";
import { FRESH_MS, hasCarry, usable } from "./freshness.ts";
import { DIFFER, expired, fundingFor, STALE, trackedHoldings } from "./balances.ts";
import { VaultFunds } from "./VaultFunds.tsx";
import { useHedgeEngine } from "./engine/index.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { ProposalNotice, useReceipt } from "./Outcome.tsx";
import type { Receipt } from "./engine/receipt.ts";
import type { Prepared, PrepareFailure } from "./engine/build.ts";

/** The signing modules load when the person asks to create, not with the screen. */
const signing = () => import("./engine/build.ts");
/** Phoenix registration loads when a member opens its setup sheet. */
const onboardingModule = () => import("./engine/onboard.ts");

const DESKTOP = "(min-width: 900px)";
const DETENT = 5;
const DEFAULT_RATIO = 50;
const DEFAULT_MOVE = -20;

function useDesktop(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(DESKTOP);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(DESKTOP).matches,
    () => true,
  );
}

// ---- formatting (exact strings in, display text out) ----

const money = (v: Exact) => usd(v, "halfEven");
const signedMoney = (v: Exact) => usd(v, "halfEven", "always");
const sol4 = (v: Exact) => tokenAmount(v, "SOL", 9, "halfEven");
function sol2(v: Exact): string {
  const p = decimalParts(v, LIMITS.sizePlaces, "halfEven");
  return `${p.negative && !p.zero ? MINUS : ""}${p.whole}.${p.fraction}${NBSP}SOL`;
}
const usdc = (v: Exact) => tokenAmount(v, "USDC", 6, "halfEven");
const moveText = (m: number) => `${m > 0 ? "+" : m < 0 ? MINUS : ""}${Math.abs(m)}%`;
const toneOf = (v: Exact) => (compare(v, "0") > 0 ? "s20-up" : compare(v, "0") < 0 ? "s20-down" : undefined);

/** Text that keeps its place while loading: drawn unseen on a well, so nothing moves when it arrives. */
function Fig({ sk, children, className, testId }: { sk?: boolean; children: ReactNode; className?: string; testId?: string }) {
  const cls = [className, sk && "s20-sk"].filter(Boolean).join(" ") || undefined;
  return <span className={cls} data-testid={testId} aria-busy={sk || undefined}>{children}</span>;
}

// ---- the ratio tape ----

function RatioTape({ ratio, onChange, onRelease, disabled }: { ratio: number; onChange: (r: number) => void; onRelease: (r: number) => void; disabled?: boolean }) {
  const [settling, setSettling] = useState(false);
  const dragging = useRef(false);
  const release = (value: number) => {
    if (!dragging.current) return;
    dragging.current = false;
    setSettling(true);
    onRelease(Math.round(value / DETENT) * DETENT);
  };
  return (
    <div
      className={settling ? "s20-tape is-settling" : "s20-tape"}
      data-testid="s20-ratio"
      onTransitionEnd={() => setSettling(false)}
    >
      <span className="s20-tape__track" aria-hidden>
        <span className="s20-tape__fill os-p-hatch" style={{ width: `${ratio}%` }} />
      </span>
      <span className="s20-tape__ticks" aria-hidden />
      <span className="s20-tape__mk" style={{ left: `${ratio}%` }} aria-hidden />
      <input
        type="range" min={0} max={100} step={1} value={ratio} disabled={disabled}
        aria-label={W.ratioLabel} aria-valuetext={ratioText(ratio)} data-testid="s20-ratio-input"
        onPointerDown={() => { dragging.current = true; setSettling(false); }}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(Number(e.target.value))}
        onPointerUp={(e) => release(Number((e.target as HTMLInputElement).value))}
        onPointerCancel={(e) => release(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e: KeyboardEvent<HTMLInputElement>) => onRelease(Number((e.target as HTMLInputElement).value))}
      />
    </div>
  );
}

// ---- venues ----

/** What a row offers: choosing it for the plan, or setting the venue up for vault 0. */
interface VenueActions {
  /** More than one venue can be chosen, so the chosen one is named. */
  several: boolean;
  onUse: (venue: VenueId) => void;
  /** Present when the person is a member who can sign; absent for watch-only. */
  onSetup?: (venue: VenueId) => void;
  retry: () => void;
}

function RowControls({ row, actions }: { row: VenueRow; actions: VenueActions }) {
  if (row.word === "unread" || row.word === "registered" || row.word === "disagreement" || row.word === "paused")
    return <Button small onClick={actions.retry} testId={`s20-venue-${row.venue}-retry`}>{W.tryAgain}</Button>;
  if (row.choosable && !row.selected) {
    return (
      <Button small onClick={() => actions.onUse(row.venue)} aria-label={W.useLabel(row.name)} testId={`s20-venue-${row.venue}-use`}>
        {W.use}
      </Button>
    );
  }
  if (row.selected && actions.several) return <span className="os-t-caption" data-testid={`s20-venue-${row.venue}-in-use`}>{W.inUse}</span>;
  if ((row.word === "needsSetup" || row.word === "updateAccess") && row.venue === "phoenix" && actions.onSetup) {
    const setup = actions.onSetup;
    return <Button small onClick={() => setup(row.venue)} testId={`s20-venue-${row.venue}-setup`}>{row.word === "updateAccess" ? "Update access" : W.setUp}</Button>;
  }
  return null;
}

const toneOfWord = (word: VenueRow["word"]) => (word === "ready" ? "pass" : word === "noClosePath" ? "stop" : "muted");

function StatusCell({ row, actions }: { row: VenueRow; actions: VenueActions }) {
  if (!row.word) return <Fig sk>{W.ready}</Fig>;
  const s = statusText(row.word, row.venue);
  return (
    <span className="s20-status">
      <ToneTag tone={toneOfWord(row.word)} glyph={null} testId={`s20-venue-${row.venue}-status`}>{s.text}</ToneTag>
      {s.why ? <span className="s20-why os-t-caption">{s.why}</span> : null}
      <RowControls row={row} actions={actions} />
    </span>
  );
}

/** `pending`: the markets read has not answered yet. A venue whose market did not arrive shows a dash. */
function VenueTable({ rows, pending, actions }: { rows: VenueRow[]; pending: boolean; actions: VenueActions }) {
  const off = (r: VenueRow) => (r.choosable ? undefined : "s20-off");
  const fact = (r: VenueRow, text: (m: PerpMarket) => string, cost?: (m: PerpMarket) => boolean) =>
    r.market ? <span className={r.choosable && cost?.(r.market) ? "s20-cost" : off(r)}>{text(r.market)}</span>
      : pending ? <Fig sk>{"0.00%"}</Fig> : <span className="s20-off">—</span>;
  const columns: Column<VenueRow>[] = [
    {
      key: "venue", head: W.venue,
      cell: (r) => (
        <span className={["s20-vname", off(r)].filter(Boolean).join(" ")} data-testid={`s20-venue-${r.venue}`}>
          <b>{r.name}</b>
          {r.experimental ? <Tag id="experimental" /> : <span className="os-t-caption">{W.perpetual}</span>}
        </span>
      ),
    },
    { key: "fee", head: W.fee, align: "end", cell: (r) => fact(r, (m) => feeText(m.feeBps)) },
    { key: "carry", head: W.carry, align: "end", cell: (r) => fact(r, (m) => hasCarry(m, Date.now()) ? carryText(m.carryAprPct.value) : "—", (m) => compare(m.carryAprPct.value, "0") < 0) },
    { key: "cap", head: W.depthOrCap, align: "end", cell: (r) => fact(r, (m) => `${W.cap} ${capText(m.maxSizeUsd)}`) },
    { key: "status", head: W.status, cell: (r) => <StatusCell row={r} actions={actions} /> },
  ];
  return (
    <div className="os-card s20-card s20-vtable">
      <Table columns={columns} rows={rows} rowKey={(r) => r.venue} best={(r) => r.selected} caption={W.secVenues} />
    </div>
  );
}

function VenueCards({ rows, pending, actions }: { rows: VenueRow[]; pending: boolean; actions: VenueActions }) {
  return (
    <div className="os-card s20-vcards">
      {rows.map((r) => {
        const s = r.word ? statusText(r.word, r.venue) : null;
        const m = r.market;
        return (
          <div key={r.venue} className={["s20-vc", r.selected && "is-best", !r.choosable && "s20-off"].filter(Boolean).join(" ")} data-testid={`s20-venue-${r.venue}`}>
            <div className="s20-between">
              <span className="s20-vc__name">
                <b className="os-t-heading">{r.name}</b>
                {r.experimental ? <Tag id="experimental" /> : null}
              </span>
              {r.word && s ? (
                <ToneTag tone={toneOfWord(r.word)} glyph={null} testId={`s20-venue-${r.venue}-status`}>{s.text}</ToneTag>
              ) : <Fig sk>{W.ready}</Fig>}
            </div>
            <div className="s20-facts">
              <div><span className="os-t-placard">{W.fee}</span><b className="os-t-mono"><Fig sk={!m && pending}>{m ? feeText(m.feeBps) : pending ? "0.00%" : "—"}</Fig></b></div>
              <div><span className="os-t-placard">{W.carry}</span><b className={["os-t-mono", m && r.choosable && compare(m.carryAprPct.value, "0") < 0 ? "s20-cost" : null].filter(Boolean).join(" ")}><Fig sk={!m && pending}>{m && hasCarry(m, Date.now()) ? carryText(m.carryAprPct.value) : pending ? "+0.0%" : "—"}</Fig></b></div>
              <div><span className="os-t-placard">{W.cap}</span><b className="os-t-mono"><Fig sk={!m && pending}>{m ? capText(m.maxSizeUsd) : pending ? "$0.00M" : "—"}</Fig></b></div>
            </div>
            <span className="os-t-caption s20-off">{s?.why ?? (r.experimental ? "" : W.perpetual)}</span>
            <RowControls row={r} actions={actions} />
          </div>
        );
      })}
    </div>
  );
}

// ---- the sign step ----

type SignState =
  | { phase: "closed" }
  | { phase: "preparing" }
  | { phase: "ready"; prepared: Prepared }
  | { phase: "sending"; prepared: Prepared }
  | { phase: "failed"; failure: PrepareFailure | { kind: "send"; message: string } };

function SignSheet({ state, venue, pending, onClose, onConfirm, onRetry }: { state: SignState; pending: boolean; venue: VenueId; onClose: () => void; onConfirm: () => void; onRetry: () => void }) {
  const open = state.phase !== "closed";
  const prepared = state.phase === "ready" || state.phase === "sending" ? state.prepared : null;
  const d = prepared ? prepared.description : null;
  const busy = state.phase === "sending" || state.phase === "preparing";
  return (
    <Sheet
      open={open} onClose={onClose} dismissible={!busy || pending} label={prepared ? W.signTitle(prepared.index) : W.createProposal}
      title={W.createProposal} meta={prepared ? `#${prepared.index}` : undefined} testId="s20-sign"
    >
      <div className="s20-sign">
        {state.phase === "failed" ? null : (
          // While it builds, the shape of what comes; once it stops, only why.
          <>
            <h3 className="os-t-heading" style={{ margin: 0 }}><Fig sk={!d}>{d?.title ?? `Open a short SOL position on ${VENUE_SHORT[venue]}`}</Fig></h3>
            {prepared && <dl className="s20-kv os-t-body" data-testid="s20-order">
              <dt>Vault 0</dt><dd>{prepared.authority.vault}</dd>
              <dt>Proposer</dt><dd>{prepared.creator}</dd>
              {prepared.action.kind === "perp.collateral" ? <>
                <dt>Transfer to Phoenix</dt><dd>{prepared.action.amount} USDC</dd>
                <dt>Trader account</dt><dd>{prepared.action.account}</dd>
              </> : <>
                {venue === "phoenix" && <><dt>Trader account</dt><dd>{prepared.action.account}</dd></>}
                <dt>Size</dt><dd>{prepared.quote.sizeBase} SOL short</dd>
                <dt>Notional</dt><dd>{prepared.action.sizeUsd ?? multiply(prepared.quote.sizeBase, prepared.quote.expectedPrice)} USD</dd>
                <dt>{venue === "phoenix" ? "Shared margin needed" : "Collateral"}</dt><dd>{prepared.quote.request.collateralUsd} USDC</dd>
                <dt>Max slippage</dt><dd>{prepared.quote.request.maxSlippageBps} bps</dd>
                <dt>Minimum price</dt><dd>{prepared.quote.limitPrice} USD</dd>
                <dt>Estimated fee</dt><dd>{prepared.quote.feeUsd} USD</dd>
                <dt>Est. liquidation</dt><dd>{compare(prepared.quote.liquidationPrice, "0") > 0 ? `${prepared.quote.liquidationPrice} USD` : "Unavailable"}</dd>
              </>}
              <dt>Time lock</dt><dd>{prepared.authority.timeLockSec} s</dd>
            </dl>}
            {prepared?.step === "open" && <p className="os-t-caption os-muted">
              {venue === "jupiter" ? "A Jupiter keeper fills the order after execution." :
                "The Phoenix order must fill within its limit at execution."} A rise in SOL can liquidate collateral. Fees and liquidation estimates can change.
            </p>}
            {prepared && <p className="os-t-body">{venue === "phoenix" && prepared.step === "open" ?
              "This order uses existing shared Phoenix margin. Your wallet pays proposal rent and fees. Approval and execution are separate steps." : W.payNote}</p>}
            {prepared?.step === "deposit" ? <p className="os-t-body" style={{ margin: 0 }} data-testid="s20-deposit-first">{W.depositFirst}</p> : null}
          </>
        )}
        {prepared ? <span className="s20-checked os-t-caption"><Glyph name="check" />{W.signChecked}</span> : null}
        {pending ? <p className="os-t-body" role="status">Checking the signed proposal. Close this sheet to check its status later.</p> : state.phase === "failed" ? (
          state.failure.kind === "endpoints" ? <NothingToSign reason="endpoints" testId="s20-sign-stop" /> :
          state.failure.kind === "refused" ? (
            // The device's check refused the built bytes: say why, and offer nothing to sign.
            <div className="os-block" role="alert" data-testid="s20-sign-refused">
              <Glyph name="x" /><span>{state.failure.refusal.message} Nothing to sign.</span>
            </div>
          ) : (
            <div className="s20-err os-t-body" role="alert" data-testid="s20-sign-error">
              <Glyph name="x" />
              <span className="s20-err__text">
                <span>{W.createError}</span>
                <span className="os-t-caption" data-testid="s20-sign-error-reason">{state.failure.message}</span>
              </span>
              <Button small onClick={onRetry}>{W.tryAgain}</Button>
            </div>
          )
        ) : (
          <HoldCreate key={prepared?.index ?? "wait"} waitForSheet disabled={!prepared || busy}
            label={busy ? "Checking proposal…" : "Hold to create"}
            accessible={`Hold to create proposal ${prepared?.index ?? ""}`} onConfirm={onConfirm} testId="s20-hold" />
        )}
      </div>
    </Sheet>
  );
}

// ---- Phoenix setup for vault 0 ----

type SetupState =
  | { phase: "closed" | "ready" | "building" | "signing" | "waiting" | "done" }
  | { phase: "failed"; message: string };

function SetupSheet({ state, pending, payer, vault, repair, onClose, onStart }: {
  state: SetupState;
  pending: Receipt | null;
  payer: string | null;
  vault: string | undefined;
  repair: boolean;
  onClose: () => void;
  onStart: () => void;
}) {
  const open = state.phase !== "closed";
  const title = repair ? "Update Phoenix access" : W.setupTitle;
  const start = repair ? "Hold to update access" : W.setupStart;
  const busy = state.phase === "building" || state.phase === "signing" || state.phase === "waiting";
  const progress = state.phase === "building" ? W.setupBuilding : state.phase === "signing" ? W.setupSigning : state.phase === "waiting" ? W.setupWaiting : null;
  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy || Boolean(pending)} label={title} title={title} testId="s20-setup">
      <div className="s20-sign">
        <h3 className="os-t-heading" style={{ margin: 0 }}>{pending ? "Check Vault 0’s Phoenix account" :
          repair ? "Update trading permissions for Vault 0’s existing Phoenix trader" : W.setupLine}</h3>
        <dl className="s20-kv os-t-body">
          <dt>Vault 0</dt><dd>{vault}</dd>
          {pending ? <><dt>Signature</dt><dd>{pending.signature}</dd></> :
            <><dt>Fee payer</dt><dd>{payer}</dd>{!repair && <><dt>Position limit</dt><dd>32</dd></>}</>}
        </dl>
        <p className="os-t-caption os-muted">{pending ? "Check the existing signature and finalized trader. No new signature is needed." :
          repair ? "Your wallet pays the network fee. No new account rent is required. Phoenix co-signs and submits. No vault funds move." : W.setupNote}</p>
        {progress ? <p className="os-t-body" role="status" style={{ margin: 0 }} data-testid="s20-setup-progress">{progress}</p> : null}
        {state.phase === "done" ? (
          <span className="s20-checked os-t-body" role="status" data-testid="s20-setup-done"><Glyph name="check" />{W.setupDone}</span>
        ) : state.phase === "failed" ? (
          <div className="s20-err os-t-body" role="alert" data-testid="s20-setup-error">
            <Glyph name="x" />
            <span className="s20-err__text">
              <span>{W.setupError}</span>
              <span className="os-t-caption">{state.message}</span>
            </span>
          </div>
        ) : null}
        {state.phase !== "done" && !busy && (pending ?
          <Button tone="primary" wide onClick={onStart} testId="s20-setup-start">{W.setupCheck}</Button> :
          <HoldCreate waitForSheet label={start} accessible={start} onConfirm={onStart} testId="s20-setup-start" />)}
      </div>
    </Sheet>
  );
}

// ---- the screen ----

interface Loaded {
  snapshot: SquadronSnapshot;
  heldSol: Exact;
  priceReading: NonNullable<ReturnType<typeof usePrices>["data"]>[string];
  navUsd: Exact;
  market: PerpMarket;
}

export function HedgePlanner() {
  const location = useLocation();
  return <HedgeScreen key={location.pathname + location.search + location.hash} location={location} />;
}

function HedgeScreen({ location }: { location: ReturnType<typeof useLocation> }) {
  const { multisig = "" } = useParams();
  const desktop = useDesktop();
  const [, setClock] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setClock(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const now = Date.now();
  const handoff = location.hash !== "";
  const suggestion = handoff ? perpSuggestion(location.hash, multisig, "open", now) : null;
  const overview = useOverview({ multisig }, { enabled: multisig !== "" });
  const prices = usePrices({ mints: ["SOL"] });
  const markets = useVenueMarkets({});
  const holdings = useMemo(() => overview.data && trackedHoldings(overview.data, multisig), [overview.data, multisig]);
  const vault0 = holdings?.rows.find(v => v.index === 0)?.address;
  const { settings, pair } = useSettings();
  const mainnet = settings.network === "mainnet-beta" && pair.ok;
  const engine = useHedgeEngine(overview.data?.snapshot);
  // Key the data by device session without writing RPC URLs or API tokens to the query cache.
  const session = useMemo(() => crypto.randomUUID(), [engine]);
  const registration = useQuery({
    queryKey: ["phoenix-registration", session, multisig, vault0],
    queryFn: () => engine!.registration(vault0!),
    enabled: Boolean(mainnet && engine && vault0),
    staleTime: 45_000, refetchInterval: 45_000,
    retry: (count, reason) => count < 1 && !(reason instanceof LiveDataError && reason.code === "ENDPOINT_MISMATCH"),
  });
  const readError = registration.failureReason ?? registration.error;
  const sourceError = !mainnet ? "Select mainnet and two independent providers to check Vault 0." :
    readError ? (readError instanceof LiveDataError && readError.code === "ENDPOINT_MISMATCH" ? DIFFER : "Vault 0 funding couldn’t be verified. Refresh balances.") :
    registration.data && expired(registration.data.observedAt, now) ? STALE : undefined;
  const trader = registration.data?.trader.state;
  const statusOpts = { enabled: vault0 !== undefined };
  const stJ = useVenueStatus({ venue: "jupiter", vault: vault0 }, statusOpts);
  const stP = useVenueStatus({ venue: "phoenix", vault: vault0 }, statusOpts);
  const stC = useVenueStatus({ venue: "percolator", vault: vault0 }, statusOpts);
  const statuses: Partial<Record<VenueId, VenueStatus>> = {
    ...(stJ.data ? { jupiter: stJ.data } : {}), ...(stP.data ? { phoenix: stP.data } : {}), ...(stC.data ? { percolator: stC.data } : {}),
  };
  const statusReads = { jupiter: stJ, phoenix: stP, percolator: stC };
  // A row whose status or market could not be read says so; its status is never made from a failed read.
  const overviewFailed = readWait(overview).failed;
  const unread = VENUE_ORDER.filter((v) => {
    const q = statusReads[v];
    if (overviewFailed || readWait(q).failed || q.failureReason) return true;
    if (!PLANNABLE.includes(v)) return false;
    const market = marketFor(markets.data ?? [], v);
    return readWait(markets).failed || !!markets.failureReason || (markets.isSuccess &&
      (!market || market.symbol !== "SOL" || !usable(market.mark, now)));
  });
  const [chosen, setChosen] = useState<VenueId>(DEFAULT_VENUE);
  // Keep an explicit selection even when its data goes stale. A new venue needs a new choice.
  const venue = suggestion?.args.venue ?? chosen;
  const rows = venueRows(markets.data ?? [], statuses, venue, unread).map((row): VenueRow => {
    return registrationRow(row, trader === "invalid" ? undefined : trader, !!sourceError || trader === "invalid" || !vault0);
  });
  const tradeReady = rows.some(r => r.selected);

  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const [committedRatio, setCommittedRatio] = useState(DEFAULT_RATIO);
  const [moved, setMoved] = useState(false);
  const [movePct, setMovePct] = useState(DEFAULT_MOVE);
  const [lev, setLev] = useState<Exact>(LIMITS.leverageCap);
  const [whatIf, setWhatIf] = useState<Exact | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  // The plan needs the squadron, the SOL price and the planned venue's SOL market. Another venue's
  // market or status failing only blanks that venue's row; it never blocks the planner.
  const plannedMarket = (markets.data ?? []).find((x) => x.venue === venue && x.symbol === "SOL");
  // A rate-limited read counts as failed while it waits for its automatic retry, so the wait is explained.
  // Any failed read waiting for its retry counts too, so the screen says why instead of a skeleton.
  const loadFailure = [overview, prices, markets].map(readWait).find((f) => f.failed);
  const loadError = loadFailure !== undefined || (markets.isSuccess && !plannedMarket);
  const reads = [overview, prices, markets, stJ, stP, stC];
  // Automatic rounds since the reads last settled; after REREADS rounds only "Try again" reads again.
  const [rounds, setRounds] = useState(0);
  const retryLoad = () => {
    setRounds(0);
    if (mainnet && engine && vault0) void registration.refetch();
    for (const q of reads) void q.refetch();
  };
  // Every read the planner waits on ends in data or words: a failed one is read again by itself.
  const again = [
    ...reads.filter((q) => q.isError),
    ...[stJ, stP, stC].filter((q) => q.data !== undefined && statusWord(q.data) === "unread"),
    ...(markets.isSuccess && PLANNABLE.some((v) => !marketFor(markets.data ?? [], v)) ? [markets] : []),
  ];
  const busy = reads.some((q) => q.fetchStatus === "fetching");
  const againError = again[0]?.error;
  const rereading = rounds < REREADS;
  useEffect(() => {
    if (again.length === 0) return setRounds(0);
    if (busy || !rereading) return;
    const t = setTimeout(() => {
      // A hidden tab does not read; react-query reads again when the tab is focused.
      if (document.hidden) return;
      setRounds((r) => r + 1);
      for (const q of new Set(again)) void q.refetch();
    }, Math.max(1000, retryReadDelay(3, againError)));
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `again` is rebuilt each render; its size and the busy state decide.
  }, [again.length, busy, againError, rereading]);

  const loaded: Loaded | null = useMemo(() => {
    const o = overview.data;
    const p = prices.data?.SOL;
    const m = plannedMarket;
    if (!o || !p || !m) return null;
    return { snapshot: o.snapshot, heldSol: holdings?.total ?? "0", priceReading: p, navUsd: o.navUsd, market: m };
  }, [overview.data, holdings, prices.data, plannedMarket]);

  const heldSol = whatIf ?? loaded?.heldSol ?? "0";
  const empty = loaded !== null && compare(heldSol, "0") <= 0;
  const planInput: PlanInput | null = useMemo(() => {
    if (!loaded || empty) return null;
    const exposure = overview.data?.exposure.find((e) => e.asset === "SOL") ?? null;
    const nav = compare(loaded.navUsd, "0") > 0 ? loaded.navUsd : "1";
    return {
      heldSol, price: loaded.priceReading.value, exposure, navUsd: nav, ratioPct: ratio, leverage: lev,
      market: loaded.market, carryModel: VENUE_CAPABILITIES[venue].carryModel, movePct,
    };
  }, [loaded, empty, heldSol, ratio, lev, movePct, overview.data, venue]);
  const plan: Plan | null = useMemo(() => (planInput ? computePlan(planInput) : null), [planInput]);
  const committed: Plan | null = useMemo(() => {
    if (!loaded || empty || committedRatio === ratio) return plan;
    const exposure = overview.data?.exposure.find((e) => e.asset === "SOL") ?? null;
    return computePlan({
      heldSol, price: loaded.priceReading.value, exposure, navUsd: compare(loaded.navUsd, "0") > 0 ? loaded.navUsd : "1",
      ratioPct: committedRatio, leverage: lev, market: loaded.market, carryModel: VENUE_CAPABILITIES[venue].carryModel, movePct,
    });
  }, [loaded, empty, committedRatio, ratio, plan, heldSol, lev, movePct, overview.data, venue]);

  const terms = suggestion && loaded && holdings?.total != null ? openSuggestion(suggestion.args, plannedMarket, loaded.heldSol) : null;
  const request = handoff ? terms?.request ?? null : committed?.request ?? null;
  const staleHoldings = !!overview.data && expired(overview.data.observedAt, now);
  const funding = holdings && fundingFor(holdings, registration.data, venue,
    (handoff ? request : plan?.request)?.collateralUsd, handoff, staleHoldings ? STALE : sourceError);
  const freshPrices = !!loaded && usable(loaded.priceReading, now) && usable(loaded.market.mark, now);
  const canQuote = Boolean(engine && request && loaded && tradeReady && freshPrices && !loadError &&
    funding && !funding.problem && ratio === committedRatio && !editing && whatIf === null);
  const quote = useQuery({
    queryKey: ["s20-quote", session, multisig, venue, request?.notionalUsd, request?.collateralUsd, request?.maxSlippageBps],
    queryFn: () => engine!.quote(request!, loaded!.market),
    enabled: canQuote,
    placeholderData: keepPreviousData,
    retry: 1,
    staleTime: 15_000, refetchInterval: 45_000,
  });
  const quoteFresh = canQuote && !quote.isError && !quote.failureReason && quote.data !== undefined &&
    !quote.isPlaceholderData && quote.data.venue === venue &&
    ratio === committedRatio && !!request && sameRequest(quote.data.request, request) &&
    (!handoff || exactOpenQuote(request, quote.data)) &&
    now - quote.data.observedAt < FRESH_MS && quote.data.observedAt <= now;
  const liq = quoteFresh && quote.data && compare(quote.data.liquidationPrice, "0") > 0 && loaded ? liquidationOf(quote.data, loaded.market.mark.value) : null;

  // identity and membership
  const { identity } = useIdentity();
  const wallet = useWallet();
  const me = identity.mode === "wallet" ? identity.key : null;
  const adapter = wallet.wallet?.adapter;
  const walletReady = Boolean(mainnet && me && wallet.connected && wallet.signTransaction && adapter?.publicKey?.toBase58() === me);
  const member = me && loaded ? loaded.snapshot.members.find(m => m.key === me && m.initiate) : undefined;
  const inSquadron = Boolean(me && overview.data?.snapshot.members.some(m => m.key === me && (m.initiate || m.vote || m.execute)));
  const receipt = useReceipt(multisig);
  const setupReceipt = useReceipt(multisig, true);
  const canCreate = Boolean(member && walletReady && (handoff ? request : plan?.request) && quoteFresh && tradeReady && !receipt.blocked &&
    !loadError && !quote.isError && !editing && whatIf === null);
  const [sign, setSign] = useState<SignState>({ phase: "closed" });
  const [setup, setSetup] = useState<SetupState>({ phase: "closed" });
  const accountWord = rows.find(row => row.venue === "phoenix")?.word;
  const availableSetup = accountWord === "needsSetup" ? "missing" : accountWord === "updateAccess" ? "restricted" : undefined;
  const [reviewedSetup, setReviewedSetup] = useState<typeof availableSetup>();
  const reviewValid = useRef(false);
  const balanceKey = JSON.stringify([holdings?.rows, funding?.read?.account, venue === "phoenix" && funding?.read?.trader]);
  const reviewedBalances = useRef("");
  const setupValid = useRef(false);
  const generation = useRef(0);
  const [ended, setEnded] = useState<"proposal" | "setup">();
  const review = useRef<{
    kind: "proposal" | "setup"; run: number; signing: ReturnType<typeof captureReviewSigner>;
    started: boolean; submitted: boolean;
  } | null>(null);
  const beginReview = (kind: "proposal" | "setup") => {
    const run = ++generation.current;
    const signing = captureReviewSigner(wallet.signTransaction, () => run === generation.current);
    review.current = { kind, run, signing, started: false, submitted: false };
    setEnded(undefined);
    return review.current;
  };
  const sendAbort = useRef<AbortController | null>(null);
  const invalidate = useCallback(() => {
    generation.current++;
    review.current = null;
    sendAbort.current?.abort();
  }, []);
  const closeSign = useCallback(() => { invalidate(); setSign({ phase: "closed" }); }, [invalidate]);
  const closeSetup = useCallback(() => { invalidate(); setSetup({ phase: "closed" }); }, [invalidate]);
  // A proposal and its venue registration are separate reviews. The receipt,
  // once saved, no longer depends on a signing session.
  useLayoutEffect(() => {
    const active = review.current;
    if (!active || active.submitted || active.signing.current()) return;
    setEnded(active.kind);
    if (active.kind === "setup") closeSetup();
    else closeSign();
  });
  useLayoutEffect(() => {
    setSign({ phase: "closed" });
    setSetup({ phase: "closed" });
    return invalidate;
  }, [multisig, vault0, me, adapter, walletReady, engine, mainnet, receipt.session, invalidate, suggestion?.expiresAt]);
  useLayoutEffect(() => {
    closeSign();
  }, [ratio, lev, venue, whatIf, editing, closeSign]);
  useLayoutEffect(() => {
    reviewValid.current = canCreate && balanceKey === reviewedBalances.current;
    setupValid.current = !!reviewedSetup && reviewedSetup === availableSetup && inSquadron && walletReady;
    // A failed refresh may retain cached query data. Remove the old review, including
    // a hold already in progress. A sent transaction always keeps its receipt path.
    if ((sign.phase === "ready" || sign.phase === "preparing") && (!reviewValid.current ||
        (sign.phase === "ready" && (!sameRequest(sign.prepared.quote.request, request) ||
          now - sign.prepared.quote.observedAt >= FRESH_MS)))) closeSign();
    if (!setupReceipt.pending && (setup.phase === "ready" || setup.phase === "failed") && !setupValid.current) closeSetup();
  }, [canCreate, balanceKey, setupReceipt.pending, reviewedSetup, availableSetup, inSquadron, walletReady,
    sign, request, now, closeSign, setup.phase, closeSetup]);
  const isCurrent = (run: number) => generation.current === run && walletReady && !!me &&
    adapter?.connected && adapter.publicKey?.toBase58() === me && currentSuggestion(location, multisig, "open");
  const active = review.current;
  const prepare = async () => {
    if (!canCreate || !engine || !loaded || !me || !quote.data || !receipt.active() || !currentSuggestion(location, multisig, "open") ||
        !usable(loaded.priceReading, Date.now()) || !usable(loaded.market.mark, Date.now())) return;
    const { run: mine, signing: session } = beginReview("proposal");
    const selected = quote.data;
    reviewedBalances.current = balanceKey;
    setSign({ phase: "preparing" });
    try {
      const { prepareHedgeProposal, PrepareError } = await signing();
      if (!session.current()) return;
      try {
        const prepared = await prepareHedgeProposal({
          rpc: engine.rpc(), now: engine.now(), snapshot: loaded.snapshot, quote: selected, creator: me,
          heldSol: loaded.heldSol, ...(handoff ? {} : { ratioPct: committedRatio }), refreshQuote: () => engine.quote(selected.request, loaded.market),
        });
        if (handoff && (prepared.step !== "open" || !request || prepared.quote.venue !== venue || !exactOpenQuote(request, prepared.quote))) {
          throw new Error("An exact open requires enough existing margin. Review any separate setup or deposit in the planner.");
        }
        if (session.current() && isCurrent(mine)) setSign({ phase: "ready", prepared });
      } catch (e) {
        if (e instanceof PrepareError) {
          if (mine === generation.current) setSign({ phase: "failed", failure: e.failure });
          return;
        }
        throw e;
      }
    } catch (e) {
      if (mine === generation.current) setSign({ phase: "failed", failure: { kind: "error", message: errorMessage(e) } });
    }
  };
  const confirm = async () => {
    if (active?.kind !== "proposal" || active.started || !active.signing.current()) return;
    const signTransaction = active.signing.signTransaction;
    if (sign.phase !== "ready" || !engine || !signTransaction || !walletReady || receipt.blocked) return;
    if (!loaded || !canCreate || !reviewValid.current || !request || !sameRequest(request, sign.prepared.quote.request) ||
        !currentSuggestion(location, multisig, "open") || (handoff && !exactOpenQuote(request, sign.prepared.quote))) {
      setSign({ phase: "failed", failure: { kind: "error", message: "Prices expired. Refresh the hedge and review again." } });
      return;
    }
    const prepared = sign.prepared;
    active.started = true;
    const mine = active.run;
    const abort = new AbortController();
    sendAbort.current = abort;
    setSign({ phase: "sending", prepared });
    let entry: Receipt | undefined;
    try {
      const { submitHedgeProposal, HedgeSubmitError } = await signing();
      if (!active.signing.current()) return;
      await receipt.lock(async () => {
        if (!active.signing.current()) return;
        try {
          const result = await submitHedgeProposal({
            rpc: engine.rpc(), broadcast: engine.broadcastPair?.(), prepared, signTransaction, settings,
            now: engine.now, pollMs: engine.confirmPollMs, signal: abort.signal,
            current: () => Boolean(isCurrent(mine) && (entry ? receipt.matches(entry) : active.signing.current() && receipt.active() && reviewValid.current &&
              usable(loaded.priceReading, Date.now()) && usable(loaded.market.mark, Date.now()))),
            onSigned: ({ signature, lastValidBlockHeight }) => {
              if (!active.signing.current()) throw new Error("Your wallet connection changed. Review the hedge again.");
              const pending: Receipt = { signature, lastValidBlockHeight, index: prepared.index, step: prepared.step,
                venue: prepared.quote.venue === "phoenix" ? "phoenix" : "jupiter" };
              receipt.save(pending);
              entry = pending;
              active.submitted = true;
            },
          });
          if (entry && isCurrent(mine) && entry.signature === result.signature) receipt.settle(entry, true);
        } catch (e) {
          if (!entry) throw e;
          if (!isCurrent(mine)) return;
          if (e instanceof HedgeSubmitError && ["expired", "failed", "notSent"].includes(e.kind)) receipt.settle(entry, false);
          else receipt.note(entry, e);
        }
      });
      if (mine === generation.current) {
        setSign({ phase: "closed" });
        document.querySelector('[data-testid="perps-result"]')?.scrollIntoView({ block: "center" });
      }
    } catch (e) {
      if (mine === generation.current) setSign({ phase: "failed", failure: { kind: "send", message: errorMessage(e) } });
    }
  };
  const openSetup = () => {
    if (!setupReceipt.pending && !availableSetup) return;
    if (!setupReceipt.pending) beginReview("setup");
    setReviewedSetup(setupReceipt.pending ? undefined : availableSetup);
    setSetup({ phase: "ready" });
  };
  const runSetup = async () => {
    if (!engine || !mainnet || !vault0 || setupReceipt.problem ||
        (!setupReceipt.pending && (!setupValid.current || !me || !reviewedSetup))) return;
    const setupReview = setupReceipt.pending ? null : active;
    if (!setupReceipt.pending && (setupReview?.kind !== "setup" || setupReview.started || !setupReview.signing.current())) return;
    if (setupReview) setupReview.started = true;
    const mine = setupReview?.run ?? ++generation.current;
    const abort = new AbortController();
    sendAbort.current = abort;
    let pending = setupReceipt.pending;
    const current = () => mine === generation.current && (pending ? setupReceipt.matches(pending) :
      !!setupReview?.signing.current() && !!isCurrent(mine) && setupValid.current && setupReceipt.active());
    const update = (next: SetupState) => { if (mine === generation.current) setSetup(next); };
    update({ phase: pending ? "waiting" : "building" });
    try {
      const { confirmPhoenixRegistration, registerPhoenixVault, RegistrationFailed } = await onboardingModule();
      if (!current()) return;
      const run = { rpc: engine.rpc(), broadcast: engine.broadcastPair?.(), settings, vault: vault0, signal: abort.signal, current };
      await setupReceipt.lock(async () => {
        if (!current()) return;
        try {
          if (pending) await confirmPhoenixRegistration({ ...run, ...pending });
          else await registerPhoenixVault({
            ...run, multisig, feePayer: me!, expected: reviewedSetup!,
            signTransaction: async tx => {
              if (!setupReview?.signing.signTransaction || !current()) throw new Error(W.setupNoSigner);
              update({ phase: "signing" });
              const signed = await setupReview.signing.signTransaction(tx);
              if (!current()) throw new Error("Your wallet connection changed. Review setup again.");
              update({ phase: "waiting" });
              return signed;
            },
            onSubmitted: receipt => {
              if (!setupReview || !current()) throw new Error("Your wallet connection changed. Review setup again.");
              const record: Receipt = { ...receipt, index: "0", venue: "phoenix", step: "register" };
              setupReceipt.save(record);
              pending = record;
              setupReview.submitted = true;
            },
          });
          if (!pending || !current() || !setupReceipt.settle(pending, true)) {
            throw new Error("Couldn’t clear the saved receipt. Check site storage and try again.");
          }
        } catch (e) {
          if (pending && current() && e instanceof RegistrationFailed) setupReceipt.settle(pending, false);
          throw e;
        }
      }, setupReceipt.pending ?? undefined);
      if (mine !== generation.current || !setupReceipt.current()) return;
      update({ phase: "done" });
      void registration.refetch();
      void stP.refetch();
    } catch (e) {
      update({ phase: "failed", message: errorMessage(e) });
    } finally {
      if (setupReview) setupReview.started = false;
    }
  };
  const venueActions: VenueActions = {
    several: rows.filter(r => r.choosable).length > 1,
    onUse: venue => {
      setChosen(venue);
      if (!desktop) resultRef.current?.scrollIntoView({ block: "start" });
    }, retry: retryLoad,
    ...(inSquadron && walletReady && !setupReceipt.problem && !setupReceipt.pending ? { onSetup: openSetup } : {}),
  };

  // phone dock: shown after the first marker move while the card's button is off screen
  const rootRef = useRef<HTMLDivElement>(null);
  const createRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [createSeen, setCreateSeen] = useState(true);
  useEffect(() => {
    const el = createRef.current;
    if (!el || desktop) return;
    const io = new IntersectionObserver(([e]) => setCreateSeen(e?.isIntersecting ?? true));
    io.observe(el);
    return () => io.disconnect();
  }, [desktop, loaded !== null]);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const place = () => {
      const bar = root.closest("main")?.nextElementSibling;
      const h = bar instanceof HTMLElement && getComputedStyle(bar).display !== "none" && getComputedStyle(bar).position === "sticky" ? bar.getBoundingClientRect().height : 0;
      root.style.setProperty("--s20-dock-bottom", `${h}px`);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [desktop]);

  // scenario strip: the 0% cell centred on open, then the price-move cell kept whole in view
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    const zero = strip?.querySelector<HTMLElement>('[data-testid="s20-scenario-0"]');
    if (strip && zero && strip.scrollWidth > strip.clientWidth) {
      const left = zero.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
      strip.scrollLeft = left - (strip.clientWidth - zero.clientWidth) / 2;
    }
  }, [loaded !== null, desktop]);
  useEffect(() => {
    const strip = stripRef.current;
    const on = strip?.querySelector<HTMLElement>(".s20-sc.is-on");
    if (!strip || !on || strip.scrollWidth <= strip.clientWidth) return;
    const left = on.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (left + on.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left + on.offsetWidth - strip.clientWidth;
  }, [loaded !== null, desktop, movePct]);

  const sk = !loaded && !loadError;
  const onRatio = (r: number) => { setRatio(r); setMoved(true); };
  const onRelease = (r: number) => { setRatio(r); setCommittedRatio(r); };

  const startEdit = () => { setDraft(whatIf ?? loaded?.heldSol ?? ""); setEditing(true); };
  const commitEdit = () => {
    const t = draft.trim();
    if (/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$/.test(t)) setWhatIf(loaded && compare(t, loaded.heldSol) === 0 ? null : t);
    setEditing(false);
  };

  // Phoenix fills whole 0.01 SOL lots: once its quote is in, every figure shown is the order's.
  const p = useMemo(
    () => shownPlan({ venue, input: planInput, plan, quote: quote.data, quoteFresh }),
    [venue, planInput, plan, quote.data, quoteFresh],
  );
  const sizeText = p ? `${sol2(p.sizeSol)} ${W.short}` : `0.00${NBSP}SOL ${W.short}`;
  const unknown = holdings?.total === null && whatIf === null;
  const sourcePanel = holdings && funding && !loadError && <VaultFunds multisig={multisig} holdings={holdings}
    funds={funding} phoenix={venue === "phoenix"} preview={whatIf !== null || editing} stale={staleHoldings}
    busy={overview.isFetching || registration.isFetching} refresh={() => {
      void overview.refetch();
      if (mainnet && engine && vault0) void registration.refetch();
    }} />;

  const resultCard = (
    <section className="s20-sec" aria-labelledby="s20-h-result" ref={resultRef}>
      <SectionHead title={W.secResult} id="s20-h-result" action={<button className="s20-link" type="button" onClick={() => {
        const table = document.getElementById("s20-h-venues");
        table?.setAttribute("tabindex", "-1");
        table?.focus();
        table?.scrollIntoView({ block: "start" });
      }}>Compare venues</button>} />
      <div className="os-card s20-card s20-res">
        {(loadError && !loaded) || unknown ? (
          // Nothing was read, so no figure is shown: zeros would read as a real result.
          <p className="os-t-body os-muted" style={{ margin: 0 }} data-testid="s20-result-wait">{unknown ? "Tracked SOL is unavailable." : W.resultWait}</p>
        ) : (<>
        <div>
          <span className="os-t-placard os-muted">{W.shortNotional}</span>
          <div className={sk ? "s20-sk" : undefined}>
            <MoneyDisplay value={p?.notionalUsd ?? "0"} rounding="halfEven" testId="s20-result-notional" />
          </div>
          <span className="os-t-caption os-muted"><Fig sk={sk} testId="s20-result-venue">{W.atVenue(sizeText, VENUE_NAMES[venue])}</Fig></span>
        </div>
        <dl className="s20-kv os-t-body">
          <dt>{venue === "phoenix" ? "Target shared collateral" : W.collateral}</dt>
          <dd data-testid="s20-result-collateral"><Fig sk={sk}>{p?.request ? <LiveValue value={committed?.collateralUsd ?? "0"}>{usdc(p.collateralUsd)}</LiveValue> : sk ? `00.00${NBSP}USDC` : "—"}</Fig></dd>
          <dt>{W.leverage}</dt>
          <dd>
            <span className="s20-lev">
              <Fig sk={sk} testId="s20-result-leverage">{p?.leverage ? leverageText(p.leverage, "halfEven") : sk ? "0.00x" : "—"}</Fig>
              {loaded ? (
                <>
                  <button type="button" className="s20-step" aria-label={W.lowerLeverage} disabled={compare(lev, LIMITS.leverageStep) <= 0}
                    onClick={() => setLev(stepLeverage(lev, -1, loaded.market))}>{MINUS}</button>
                  <button type="button" className="s20-step" aria-label={W.raiseLeverage} disabled={compare(lev, leverageCeiling(loaded.market)) >= 0}
                    onClick={() => setLev(stepLeverage(lev, 1, loaded.market))} data-testid="s20-leverage-up">+</button>
                </>
              ) : null}
            </span>
          </dd>
          <dt>Estimated opening fee</dt>
          <dd><Fig sk={sk}>{quoteFresh && quote.data ? `${quote.data.feeUsd} USD` : "—"}</Fig></dd>
          <dt>{W.liquidation}</dt>
          <dd data-testid="s20-result-liquidation">
            <Fig sk={sk || (request !== null && !liq && quote.isFetching)}>
              {liq && p?.request ? <>{money(liq.price)} <span className="s20-faint">{percent(liq.distancePct, 1, "halfEven", "always")}</span></> : "—"}
            </Fig>
          </dd>
          <dt>{W.carry}</dt>
          <dd data-testid="s20-result-carry"><Fig sk={sk}>{p?.carryYearUsd && loaded && hasCarry(loaded.market, now) ? `${money(p.carryYearUsd.value)} ${W.yearly}` : sk ? `${MINUS}$00.00 ${W.yearly}` : "—"}</Fig></dd>
          <dt>{W.remaining}</dt>
          <dd data-testid="s20-result-remaining"><Fig sk={sk}>{p ? sol4(p.afterSol) : "0.0000 SOL"}</Fig></dd>
        </dl>
        {quote.isError && canQuote ? (
          <div className="s20-err os-t-body" role="alert" data-testid="s20-quote-error">
            <Glyph name="x" /><span>{venue === DEFAULT_VENUE ? W.quoteError : W.quoteErrorAt(VENUE_SHORT[venue])}</span>
            <Button small onClick={() => void quote.refetch()}>{W.tryAgain}</Button>
          </div>
        ) : null}
        <div>
          <span className="os-t-placard os-muted">{W.netSolExposure}</span>
          <div style={{ marginTop: "var(--spacing-3)" }} className={sk ? "s20-sk" : undefined}>
            <ExposureBars plan={p} />
          </div>
        </div>
        </>)}
        <div ref={createRef} className="s20-res" style={{ gap: "var(--spacing-2)" }}>
          {ended === "proposal" && <p role="status" className="os-t-body-small">Your wallet connection changed. Review the hedge again to continue.</p>}
          {editing || whatIf !== null ? <div className="s20-block os-t-body">This amount is for preview only. Reset to vault holdings to create a proposal.</div> :
            receipt.pending ? <div className="s20-block os-t-body">Check the pending transaction above before creating another proposal.</div> :
            !mainnet ? <div className="s20-block os-t-body">Select mainnet and two independent endpoints in settings to trade.</div> :
            me === null || (loaded && !member) || !walletReady ? (
            <div className="s20-block os-t-body" data-testid="s20-watch">{W.watchOnly}</div>
          ) : (
            <Button tone="primary" wide disabled={!canCreate || empty} onClick={() => void prepare()} testId="s20-create">
              {p && p.request === null ? W.pickRatio : W.createProposal}
            </Button>
          )}
          {loaded && (!tradeReady || !freshPrices || loadError || (canQuote && !quoteFresh && !quote.isFetching && !quote.isError)) &&
            <div className="s20-between os-t-caption">
            {loadError ? "Read failed. These figures are a preview." : !freshPrices ? "Price expired. This is a preview." :
              !tradeReady ? "Choose a ready venue or refresh its status." : "Refresh the quote before review."}
            <Button small onClick={() => { retryLoad(); if (canQuote) void quote.refetch(); }}>Refresh</Button>
          </div>}
          <p className="s20-note os-t-caption">If SOL rises, the short can lose its collateral. Carry and liquidation are estimates.</p>
          <p className="s20-note os-t-caption">{venue === "phoenix" ?
            "Phoenix uses shared margin. A shortfall needs a separate deposit proposal. Your wallet pays proposal rent and fees." : W.payNote}</p>
        </div>
      </div>
    </section>
  );

  if (handoff) {
    const args = suggestion?.args;
    const reason = !suggestion ? INVALID_SUGGESTION : terms?.reason ??
      (loadError ? "This market or its pricing is unavailable." : !loaded ? "Checking the squadron and market…" :
        funding?.problem ? null :
        !tradeReady ? "The selected venue is unavailable or needs setup. Check its status in the planner." :
        !freshPrices ? "The SOL price or venue mark expired. Refresh prices before review." :
        canQuote && quote.isError ? "The venue could not quote these exact amounts." :
        !walletReady || !member ? "Connect a member wallet with proposal permission on mainnet." :
        receipt.pending ? "Check the previous submission before starting another proposal." :
        !quoteFresh && quote.data && request && !exactOpenQuote(request, quote.data) ?
        "The quoted order cannot match this exact USD notional." : !quoteFresh ? "Waiting for a fresh quote…" : null);
    return (
      <div className="s20" data-testid="s20" ref={rootRef}>
        <KitStyles />
        <style href="opensquadron-s20" precedence="default">{hedgeCss}</style>
        <header className="s20-head">
          <h1 className="os-t-title">Review hedge draft</h1>
          <p className="os-t-body os-muted">Anyone can create a draft link. Verify every term before proposing an order.</p>
        </header>
        <ProposalNotice multisig={multisig} source={mainnet ? engine : null} receipt={receipt} />
        <section className="os-card s20-card s20-sign" data-testid="open-draft" aria-label="Draft terms">
          {args && suggestion && <>
            <h2 className="os-t-heading">Open {args.symbol} {args.side} · {VENUE_NAMES[venue]}{args.venue ? "" : " (default)"}</h2>
            <dl className="s20-kv os-t-body">
              <dt>Vault {args.vaultIndex ?? 0}</dt><dd>{(args.vaultIndex ?? 0) === 0 ? vault0 ?? "Checking…" : "Unsupported"}</dd>
              <dt>Requested notional</dt><dd>{args.notionalUsd} USD</dd>
              <dt>{args.collateralUsd !== undefined ? "Requested collateral" : venue === "phoenix" ? "Shared margin needed" : "Calculated collateral"}</dt>
              <dd>{args.collateralUsd ?? request?.collateralUsd ?? "Unavailable"}{args.collateralUsd || request ? " USDC" : ""}</dd>
              <dt>Max slippage</dt><dd>{args.maxSlippageBps ?? LIMITS.maxSlippageBps} bps{args.maxSlippageBps === undefined && " (default)"}</dd>
              {quoteFresh && quote.data && <>
                <dt>Quoted size</dt><dd>{quote.data.sizeBase} SOL</dd>
                <dt>Minimum price</dt><dd>{quote.data.limitPrice} USD</dd>
                <dt>Estimated fee</dt><dd>{quote.data.feeUsd} USD</dd>
              </>}
              <dt>Link expires in</dt><dd>{Math.ceil((suggestion.expiresAt - now) / 1000)} s</dd>
            </dl>
            {loaded && <SourceChip reading={loaded.market.mark} now={now} freshMs={FRESH_MS} />}
            {!terms?.reason && sourcePanel}
            <p className="os-t-caption os-muted">Signing creates a proposal. The order can fill only after approval and execution. A rise in SOL can liquidate collateral.</p>
          </>}
          {reason && <p role="status" className="os-t-body">{reason}</p>}
          {args && <Button tone="primary" disabled={!canCreate || sign.phase !== "closed"} onClick={() => void prepare()}>Review proposal</Button>}
          {args && (loadError || !freshPrices || !tradeReady || (canQuote && (quote.isError || !quoteFresh))) &&
            <Button onClick={() => { retryLoad(); if (canQuote) void quote.refetch(); }} disabled={busy}>Refresh market</Button>}
          <Link replace to={`/s/${multisig}/hedge`}>Discard draft and open planner</Link>
        </section>
        <SignSheet state={sign} pending={receipt.blocked} venue={venue} onClose={closeSign} onConfirm={() => void confirm()} onRetry={() => void prepare()} />
      </div>
    );
  }

  return (
    <div className="s20" data-testid="s20" ref={rootRef}>
      <KitStyles />
      <style href="opensquadron-s20" precedence="default">{hedgeCss}</style>

      <header className="s20-head">
        <h1 className="os-t-title">{W.title}</h1>
        <p className="os-t-body os-muted">{W.lede}</p>
      </header>

      <ProposalNotice multisig={multisig} source={mainnet ? engine : null} receipt={receipt} />
      {setupReceipt.problem && <p className="s20-card os-card" role="alert">Phoenix setup. {setupReceipt.problem}</p>}
      {setupReceipt.pending && <div className="s20-between os-card s20-card" role="status">
        Phoenix registration is awaiting confirmation.
        <Button onClick={openSetup} disabled={!engine || !mainnet}>{W.setupCheck}</Button>
      </div>}
      <div className="s20-cols">
        <div className="s20-col">
          <section className="s20-sec" aria-labelledby="s20-h-ratio">
            <SectionHead no="01" title={W.secRatio} id="s20-h-ratio" />
            {loadError ? (
              <div className="os-card s20-card s20-err os-t-body" role="alert" data-testid="s20-error">
                <Glyph name="x" /><span><ReadErrorText error={loadFailure?.error} retrying={rereading} fallback={rereading ? W.loadError : W.loadStopped} /></span>
                <Button small onClick={retryLoad}>{W.tryAgain}</Button>
              </div>
            ) : (
              <div className="os-card s20-plan">
                <div className="s20-plan__head" data-testid="s20-exposure">
                  <span className="os-t-placard">{editing || whatIf !== null ? "What-if size" : W.solHeld}</span>
                  {editing ? (
                    <input
                      className="s20-input" inputMode="decimal" autoFocus value={draft} aria-label={W.whatIfLabel}
                      onChange={(e) => setDraft(e.target.value)} onBlur={commitEdit}
                      onKeyDown={(e) => { if (e.key === "Enter") commitEdit(); if (e.key === "Escape") setEditing(false); }}
                    />
                  ) : (
                    <Fig sk={sk} className="s20-held">{unknown ? "Unavailable" : `${heldSol}${NBSP}SOL`}</Fig>
                  )}
                  <Fig sk={sk} className="os-muted os-num">{p ? money(p.exposureUsd) : unknown ? "—" : empty ? money("0") : "$000.00"}</Fig>
                  <span className="s20-plan__end">
                    {whatIf !== null ? <ToneTag tone="muted" glyph={null}>{W.whatIf}</ToneTag> : null}
                    {whatIf !== null ? (
                      <button type="button" className="s20-link" onClick={() => { setWhatIf(null); setEditing(false); }}>{W.reset}</button>
                    ) : (
                      <button type="button" className="s20-link" onClick={startEdit} disabled={!loaded} data-testid="s20-exposure-edit">{W.edit}</button>
                    )}
                  </span>
                </div>
                {empty ? (
                  <div className="s20-plan__body" data-testid="s20-empty">
                    <p className="os-t-heading" style={{ margin: 0 }}>{unknown ? "Sizing unavailable" : whatIf !== null ? "Zero preview size" : W.emptyTitle}</p>
                    <p className="os-t-body os-muted" style={{ margin: 0 }}>{W.emptyLine}</p>
                  </div>
                ) : (
                  <div className="s20-plan__body">
                    <div className="s20-between">
                      <span className="os-t-caption os-muted">{W.dragToSet}</span>
                      <span className="os-t-mono s20-ratio-line">
                        <b className="s20-ratio" data-testid="s20-ratio-value">{ratioText(ratio)}</b>{" "}
                        <Fig sk={sk}>{sizeText}</Fig>
                      </span>
                    </div>
                    <RatioTape ratio={ratio} onChange={onRatio} onRelease={onRelease} disabled={!loaded} />
                    <div className="s20-scale os-t-mono-small" aria-hidden>
                      <span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span>
                    </div>
                  </div>
                )}
                {sourcePanel}
              </div>
            )}
          </section>

          {!desktop && resultCard}

          <section className="s20-sec" aria-labelledby="s20-h-move">
            <SectionHead no="02" title={W.secMove} id="s20-h-move" />
            <div className="os-card s20-card" data-testid="s20-price-move">
              <div className="s20-between">
                <span className="os-t-placard os-muted">{W.priceMove}</span>
                <span className="s20-plan__end">
                  {loaded ? <SourceChip reading={loaded.priceReading} now={Date.now()} freshMs={FRESH_MS} testId="s20-price-source" /> : null}
                  <b className="os-t-mono">{moveText(movePct)}</b>
                </span>
              </div>
              <input
                className="s20-range" type="range" min={-50} max={50} step={5} value={movePct}
                aria-label={W.priceMoveLabel} aria-valuetext={moveText(movePct)} onChange={(e) => setMovePct(Number(e.target.value))}
              />
              <div className="s20-out os-t-body">
                <span>{W.hedged} <b><Fig sk={!p && !empty && !loadError}>{p ? signedMoney(p.atMove.hedgedUsd) : empty || loadError ? "—" : "−$00.00"}</Fig></b></span>
                <span>{W.unhedged} <b><Fig sk={!p && !empty && !loadError}>{p ? signedMoney(p.atMove.unhedgedUsd) : empty || loadError ? "—" : "−$00.00"}</Fig></b></span>
              </div>
            </div>
          </section>

          <section className="s20-sec" aria-labelledby="s20-h-venues">
            <SectionHead no="03" title={W.secVenues} id="s20-h-venues" />
            {ended === "setup" && <p role="status" className="os-t-body-small">Your wallet connection changed. Open Phoenix setup again to continue.</p>}
            {desktop ? <VenueTable rows={rows} pending={markets.isPending} actions={venueActions} /> : <VenueCards rows={rows} pending={markets.isPending} actions={venueActions} />}
          </section>
        </div>

        {desktop && <div className="s20-col s20-sticky">{resultCard}</div>}
      </div>

      <section className="s20-sec" aria-labelledby="s20-h-scen">
        <SectionHead no="05" title={W.secScenarios} id="s20-h-scen" action={<span className="os-t-placard os-faint">{W.hedgedOverUnhedged}</span>} />
        <div className="s20-scs" data-testid="s20-scenario" ref={stripRef} tabIndex={0} role="region" aria-label="Scenarios from a 50% drop to a 50% rise">
          {SCENARIO_MOVES.map((m, i) => {
            const c = p?.scenarios[i];
            const on = Math.round(movePct / 10) * 10 === m;
            return (
              <div key={m} className={on ? "s20-sc is-on" : "s20-sc"} data-testid={`s20-scenario-${m}`}>
                <span className="os-t-mono-small">{moveText(m)}</span>
                <b className={["os-t-caption", c ? toneOf(c.hedgedUsd) : null].filter(Boolean).join(" ")}><Fig sk={!c && !empty && !loadError}>{c ? signedMoney(c.hedgedUsd) : empty || loadError ? "—" : "−$00.00"}</Fig></b>
                <span className="s20-un os-t-caption"><Fig sk={!c && !empty && !loadError}>{c ? signedMoney(c.unhedgedUsd) : empty || loadError ? "—" : "−$00.00"}</Fig></span>
              </div>
            );
          })}
        </div>
      </section>

      {!desktop && moved && !createSeen && p && !receipt.blocked && !editing && whatIf === null ? (
        <div className="s20-dock" data-testid="s20-dock">
          <button type="button" className="s20-dock__sum" onClick={() => resultRef.current?.scrollIntoView({ block: "start" })}>
            {`Short ${money(p.notionalUsd)}`}
          </button>
          {member ? (
            <Button tone="primary" disabled={!canCreate} onClick={() => void prepare()}>{p.request === null ? W.pickRatio : W.createProposal}</Button>
          ) : null}
        </div>
      ) : null}

      <SignSheet state={sign} pending={receipt.blocked} venue={venue} onClose={closeSign} onConfirm={() => void confirm()} onRetry={() => void prepare()} />
      <SetupSheet state={setup} pending={setupReceipt.pending} payer={me} vault={vault0} repair={reviewedSetup === "restricted"}
        onClose={closeSetup} onStart={() => void runSetup()} />
    </div>
  );
}

function ExposureBars({ plan }: { plan: Plan | null }) {
  if (!plan) return <MeterRows rows={[{ key: "now", label: W.now, fill: "100", value: "0.0000 SOL" }, { key: "after", label: W.after, fill: "50", value: "0.0000 SOL", pattern: "hatch" }]} />;
  const top = compare(plan.nowSol, plan.afterSol) >= 0 ? plan.nowSol : plan.afterSol;
  const fill = (v: Exact) => (compare(v, "0") <= 0 || compare(top, "0") <= 0 ? "0" : shareOf(v, top));
  return (
    <MeterRows
      testId="s20-exposure-bars"
      rows={[
        { key: "now", label: W.now, fill: fill(plan.nowSol), value: sol4(plan.nowSol) },
        { key: "after", label: W.after, fill: fill(plan.afterSol), value: sol4(plan.afterSol), pattern: "hatch" },
      ]}
    />
  );
}
