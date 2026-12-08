/**
 * S20 Hedge planner (docs/design/screens/cut1/S20-hedge-planner.md).
 *
 * Design intent: the signer drags one magenta marker on the ratio tape and reads the short it implies;
 * the tape's top sits at or above 0.46 of the window height on desktop and 0.38 on a 390 px phone; the
 * result (short notional in the display role) updates in the same frame; inputs and result split 58/42
 * with `space.6` between; one filled button, "Create proposal", at `layout.controlHeight`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Exact, PerpMarket, SquadronSnapshot, VenueId, VenueStatus } from "@opensquadron/contracts";
import { compare, fromRaw, sum } from "@opensquadron/risk";
import {
  Button, Glyph, HoldToConfirm, KitStyles, LiveValue, MeterRows, MoneyDisplay, NothingToSign, NBSP, SectionHead, Sheet,
  SourceChip, Table, ToneTag, Tag, decimalParts, leverage as leverageText, percent, shareOf, tokenAmount, usd, MINUS,
} from "@opensquadron/ui-web";
import type { Column } from "@opensquadron/ui-web";
import { errorMessage, navigate, ReadErrorText, readWait, rpcMessage, useIdentity, useParams } from "../../app/index.ts";
import { REREADS, retryReadDelay } from "../../app/readError.ts";
import { useOverview, usePrices, useVenueMarkets, useVenueStatus } from "../../data/api/index.ts";
import { computePlan, leverageCeiling, liquidationOf, LIMITS, SCENARIO_MOVES, shownPlan, stepLeverage } from "./plan.ts";
import type { Plan, PlanInput } from "./plan.ts";
import {
  capText, carryText, DEFAULT_VENUE, feeText, marketFor, PLANNABLE, plannedVenue, statusText, statusWord, VENUE_CAPABILITIES, VENUE_NAMES, VENUE_ORDER, VENUE_SHORT, venueRows,
} from "./venues.ts";
import type { VenueRow } from "./venues.ts";
import { ratioText, W } from "./words.ts";
import { hedgeCss } from "./styles.ts";
import { useHedgeEngine } from "./engine/index.ts";
import type { PendingHedge, Prepared, PrepareFailure } from "./engine/build.ts";

/** The signing modules load when the person asks to create, not with the screen. */
const signing = () => import("./engine/build.ts");
/** Phoenix registration loads when a member opens its setup sheet. */
const onboardingModule = () => import("./engine/onboard.ts");

const DESKTOP = "(min-width: 900px)";
const FRESH_MS = 60_000;
const TOAST_MS = 1600;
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
}

function RowControls({ row, actions }: { row: VenueRow; actions: VenueActions }) {
  if (row.choosable && !row.selected) {
    return (
      <Button small onClick={() => actions.onUse(row.venue)} aria-label={W.useLabel(row.name)} testId={`s20-venue-${row.venue}-use`}>
        {W.use}
      </Button>
    );
  }
  if (row.selected && actions.several) return <span className="os-t-caption" data-testid={`s20-venue-${row.venue}-in-use`}>{W.inUse}</span>;
  if (row.word === "needsSetup" && row.venue === "phoenix" && actions.onSetup) {
    const setup = actions.onSetup;
    return <Button small onClick={() => setup(row.venue)} testId={`s20-venue-${row.venue}-setup`}>{W.setUp}</Button>;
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
    { key: "carry", head: W.carry, align: "end", cell: (r) => fact(r, (m) => carryText(m.carryAprPct.value), (m) => compare(m.carryAprPct.value, "0") < 0) },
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
              <div><span className="os-t-placard">{W.carry}</span><b className={["os-t-mono", m && r.choosable && compare(m.carryAprPct.value, "0") < 0 ? "s20-cost" : null].filter(Boolean).join(" ")}><Fig sk={!m && pending}>{m ? carryText(m.carryAprPct.value) : pending ? "+0.0%" : "—"}</Fig></b></div>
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

function SignSheet({ state, venue, onClose, onConfirm, onRetry }: { state: SignState; venue: VenueId; onClose: () => void; onConfirm: () => void; onRetry: () => void }) {
  const open = state.phase !== "closed";
  const prepared = state.phase === "ready" || state.phase === "sending" ? state.prepared : null;
  const d = prepared ? prepared.description : null;
  const busy = state.phase === "sending" || state.phase === "preparing";
  return (
    <Sheet
      open={open} onClose={onClose} dismissible={!busy} label={prepared ? W.signTitle(prepared.index) : W.createProposal}
      title={W.createProposal} meta={prepared ? `#${prepared.index}` : undefined} testId="s20-sign"
    >
      <div className="s20-sign">
        {state.phase === "failed" ? null : (
          // While it builds, the shape of what comes; once it stops, only why.
          <>
            <h3 className="os-t-heading" style={{ margin: 0 }}><Fig sk={!d}>{d?.title ?? `Open a short SOL position on ${VENUE_SHORT[venue]}`}</Fig></h3>
            <ul className="os-t-caption">
              {(d?.lines ?? ["Size 000 USD", "Collateral 00.0 USDC", "Limit price 000.00 USD"]).map((line, i) => <li key={i}><Fig sk={!d}>{line}</Fig></li>)}
            </ul>
            {prepared?.step === "deposit" ? <p className="os-t-body" style={{ margin: 0 }} data-testid="s20-deposit-first">{W.depositFirst}</p> : null}
          </>
        )}
        {prepared ? <span className="s20-checked os-t-caption"><Glyph name="check" />{W.signChecked}</span> : null}
        {state.phase === "failed" ? (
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
          <HoldToConfirm
            key={prepared ? prepared.index : "wait"}
            verb="approve" object={prepared ? `proposal ${prepared.index}` : ""} disabled={!prepared}
            onConfirm={onConfirm} testId="s20-hold"
          />
        )}
      </div>
    </Sheet>
  );
}

// ---- Phoenix setup for vault 0 ----

type SetupState = (
  | { phase: "closed" }
  | { phase: "ready" }
  | { phase: "building" }
  | { phase: "signing" }
  | { phase: "waiting" }
  | { phase: "done" }
  | { phase: "failed"; message: string }
) & {
  /** The registration Phoenix accepted for this vault: checked again, never replaced by a new signature. */
  submitted?: string;
};

function SetupSheet({ state, onClose, onStart }: { state: SetupState; onClose: () => void; onStart: () => void }) {
  const open = state.phase !== "closed";
  const busy = state.phase === "building" || state.phase === "signing" || state.phase === "waiting";
  const progress = state.phase === "building" ? W.setupBuilding : state.phase === "signing" ? W.setupSigning : state.phase === "waiting" ? W.setupWaiting : null;
  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={W.setupTitle} title={W.setupTitle} testId="s20-setup">
      <div className="s20-sign">
        <h3 className="os-t-heading" style={{ margin: 0 }}>{W.setupLine}</h3>
        <p className="os-t-caption os-muted" style={{ margin: 0 }}>{W.setupNote}</p>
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
            <Button small onClick={onStart}>{W.tryAgain}</Button>
          </div>
        ) : (
          <Button tone="primary" wide loading={busy} disabled={busy} onClick={onStart} testId="s20-setup-start">{state.submitted ? W.setupCheck : W.setupStart}</Button>
        )}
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
  const { multisig = "" } = useParams();
  const desktop = useDesktop();
  const overview = useOverview({ multisig }, { enabled: multisig !== "" });
  const prices = usePrices({ mints: ["SOL"] });
  const markets = useVenueMarkets({});
  const vault0 = overview.data?.snapshot.vaults.find((v) => v.index === 0)?.address;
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
    return (!q.data && (readWait(q).failed || overviewFailed)) || (PLANNABLE.includes(v) && markets.isSuccess && !marketFor(markets.data ?? [], v));
  });
  const [chosen, setChosen] = useState<VenueId>(DEFAULT_VENUE);
  const offered = venueRows(markets.data ?? [], statuses, chosen, unread);
  const venue = plannedVenue(offered, chosen);
  const rows = venue === chosen ? offered : venueRows(markets.data ?? [], statuses, venue, unread);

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
  const loadFailure = [overview, prices, markets, ...(venue === DEFAULT_VENUE ? [stJ] : [])].map(readWait).find((f) => f.failed);
  const loadError = loadFailure !== undefined || (markets.isSuccess && !plannedMarket);
  const reads = [overview, prices, markets, stJ, stP, stC];
  // Automatic rounds since the reads last settled; after REREADS rounds only "Try again" reads again.
  const [rounds, setRounds] = useState(0);
  const retryLoad = () => {
    setRounds(0);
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
    const held = sum(o.balances.filter((b) => b.holder === "vault" && b.asset.mint === "SOL").map((b) => fromRaw(b.amount, b.asset.decimals)));
    return { snapshot: o.snapshot, heldSol: held, priceReading: p, navUsd: o.navUsd, market: m };
  }, [overview.data, prices.data, plannedMarket]);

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

  const engine = useHedgeEngine(loaded?.snapshot);
  const request = committed?.request ?? null;
  const quote = useQuery({
    queryKey: ["s20-quote", multisig, venue, request?.notionalUsd, request?.collateralUsd, request?.maxSlippageBps],
    queryFn: () => engine!.quote(request!, loaded!.market),
    enabled: engine !== null && request !== null && loaded !== null,
    placeholderData: keepPreviousData,
    retry: 1,
    staleTime: 15_000,
  });
  const quoteFresh = quote.data !== undefined && !quote.isPlaceholderData && quote.data.venue === venue && ratio === committedRatio && request !== null &&
    compare(quote.data.request.notionalUsd, request.notionalUsd) === 0 && compare(quote.data.request.collateralUsd, request.collateralUsd) === 0;
  const liq = quote.data && quote.data.venue === venue && loaded && request ? liquidationOf(quote.data, loaded.market.mark.value) : null;

  // identity and membership
  const { identity } = useIdentity();
  const wallet = useWallet();
  const me = identity.mode === "wallet" ? identity.key : null;
  const member = me && loaded ? loaded.snapshot.members.find((m) => m.key === me && m.initiate && m.vote) : undefined;
  // Phoenix registration is signed and paid by the member's own wallet, with no proposal: any permission will do.
  const inSquadron = me && loaded ? loaded.snapshot.members.some((m) => m.key === me && (m.initiate || m.vote || m.execute)) : false;
  const canCreate = member !== undefined && plan?.request != null && quoteFresh && !quote.isError;

  // sign step
  const [sign, setSign] = useState<SignState>({ phase: "closed" });
  const [pendingHedge, setPendingHedge] = useState<PendingHedge | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Each prepare and each close takes a new number; only the latest prepare may fill the sheet, so a
  // slow build for an earlier quote never lands under the hold after the person changed the plan.
  const generation = useRef(0);
  const sendAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { sendAbort.current?.abort(); }, []);
  useEffect(() => {
    setPendingHedge(null);
  }, [multisig, me]);
  const closeSign = useCallback(() => {
    generation.current += 1;
    sendAbort.current?.abort();
    setSign({ phase: "closed" });
  }, []);
  const watchPending = useCallback(async (entry: PendingHedge) => {
    if (!engine) return;
    const mine = ++generation.current;
    sendAbort.current?.abort();
    const abort = new AbortController();
    sendAbort.current = abort;
    setSign({ phase: "sending", prepared: entry.prepared });
    try {
      const { watchHedgeProposal, HedgeSubmitError } = await signing();
      try {
        await watchHedgeProposal({
          rpc: engine.rpc(),
          broadcast: engine.broadcastPair?.(),
          pending: entry,
          signal: abort.signal,
        });
        if (mine !== generation.current || abort.signal.aborted) return;
        setPendingHedge(null);
        setSign({ phase: "closed" });
        setToast(W.created(entry.prepared.index));
        window.setTimeout(() => navigate(`/s/${multisig}/proposals/${entry.prepared.index}`), TOAST_MS);
      } catch (e) {
        if (mine !== generation.current || abort.signal.aborted) return;
        if (e instanceof HedgeSubmitError && e.kind === "cancelled") return;
        if (e instanceof HedgeSubmitError && e.kind === "undecided" && e.pending) {
          setPendingHedge(e.pending);
        } else if (e instanceof HedgeSubmitError && (e.kind === "expired" || e.kind === "failed" || e.kind === "notSent")) {
          setPendingHedge(null);
        }
        setSign({ phase: "failed", failure: { kind: "send", message: errorMessage(e) } });
      }
    } catch (e) {
      if (mine !== generation.current || abort.signal.aborted) return;
      setSign({ phase: "failed", failure: { kind: "send", message: errorMessage(e) } });
    }
  }, [engine, multisig]);
  const prepare = useCallback(async () => {
    if (pendingHedge) {
      await watchPending(pendingHedge);
      return;
    }
    if (!engine || !loaded || !me || !quote.data) return;
    const mine = ++generation.current;
    setSign({ phase: "preparing" });
    const { prepareHedgeProposal, PrepareError } = await signing();
    try {
      const prepared = await prepareHedgeProposal({ rpc: engine.rpc(), now: engine.now(), snapshot: loaded.snapshot, quote: quote.data, creator: me });
      if (mine === generation.current) setSign({ phase: "ready", prepared });
    } catch (e) {
      if (mine === generation.current) setSign({ phase: "failed", failure: e instanceof PrepareError ? e.failure : { kind: "error", message: rpcMessage(e) ?? String(e) } });
    }
  }, [engine, loaded, me, quote.data, pendingHedge, watchPending]);
  const confirm = useCallback(async () => {
    if (sign.phase !== "ready" || !engine || !wallet.signTransaction) return;
    const prepared = sign.prepared;
    const mine = generation.current;
    sendAbort.current?.abort();
    const abort = new AbortController();
    sendAbort.current = abort;
    setSign({ phase: "sending", prepared });
    let signedEntry: PendingHedge | null = null;
    try {
      const { submitHedgeProposal, HedgeSubmitError } = await signing();
      try {
        await submitHedgeProposal({
          rpc: engine.rpc(),
          broadcast: engine.broadcastPair?.(),
          prepared,
          signTransaction: wallet.signTransaction,
          pollMs: engine.confirmPollMs,
          signal: abort.signal,
          onSigned: (entry) => {
            signedEntry = entry;
            setPendingHedge(entry);
          },
        });
        if (mine !== generation.current || abort.signal.aborted) return;
        setPendingHedge(null);
        setSign({ phase: "closed" });
        setToast(W.created(prepared.index));
        window.setTimeout(() => navigate(`/s/${multisig}/proposals/${prepared.index}`), TOAST_MS);
      } catch (e) {
        if (mine !== generation.current || abort.signal.aborted) return;
        if (e instanceof HedgeSubmitError && e.kind === "cancelled") return;
        if (e instanceof HedgeSubmitError && e.kind === "undecided" && e.pending) {
          setPendingHedge(e.pending);
        } else if (
          !signedEntry ||
          (e instanceof HedgeSubmitError && (e.kind === "expired" || e.kind === "failed" || e.kind === "notSent"))
        ) {
          setPendingHedge(null);
        } else {
          setPendingHedge(signedEntry);
        }
        setSign({ phase: "failed", failure: { kind: "send", message: errorMessage(e) } });
      }
    } catch (e) {
      if (mine !== generation.current || abort.signal.aborted) return;
      if (signedEntry) setPendingHedge(signedEntry);
      setSign({ phase: "failed", failure: { kind: "send", message: errorMessage(e) } });
    }
  }, [sign, engine, wallet.signTransaction, multisig]);

  // venue choice and Phoenix setup for vault 0
  const [setup, setSetup] = useState<SetupState>({ phase: "closed" });
  const setupRun = useRef(0);
  useEffect(() => {
    setupRun.current += 1;
    setSetup({ phase: "closed" });
  }, [vault0]);
  const closeSetup = useCallback(() => {
    setupRun.current += 1;
    setSetup((s) => ({ phase: "closed", ...(s.submitted ? { submitted: s.submitted } : {}) }));
  }, []);
  const openSetup = useCallback(() => {
    setSetup((s) => ({ phase: "ready", ...(s.submitted ? { submitted: s.submitted } : {}) }));
  }, []);
  const runSetup = useCallback(async () => {
    if (!engine || !me || !vault0) return;
    const sign = wallet.signTransaction;
    const mine = ++setupRun.current;
    let submitted = setup.submitted;
    const set = (next: SetupState) => {
      if (mine === setupRun.current) setSetup({ ...next, ...(submitted ? { submitted } : {}) });
    };
    if (!sign && !submitted) {
      set({ phase: "failed", message: W.setupNoSigner });
      return;
    }
    set({ phase: submitted ? "waiting" : "building" });
    try {
      const { setUpPhoenixVault, RegistrationFailed, RegistrationPending } = await onboardingModule();
      try {
        await setUpPhoenixVault({
          rpc: engine.rpc(), vault: vault0, feePayer: me, submitted: submitted ?? null,
          signTransaction: async (tx) => {
            if (!sign) throw new Error(W.setupNoSigner);
            set({ phase: "signing" });
            const signed = await sign(tx);
            set({ phase: "waiting" });
            return signed;
          },
          onSubmitted: (signature) => { submitted = signature; },
          onboarded: async () => (await stP.refetch()).data?.onboarded === true,
        });
        submitted = undefined;
        set({ phase: "done" });
        void stP.refetch();
      } catch (e) {
        // Only a registration the chain reported failed is dropped; a late one is checked again.
        if (e instanceof RegistrationFailed) submitted = undefined;
        else if (e instanceof RegistrationPending) submitted = e.signature;
        set({ phase: "failed", message: errorMessage(e) });
      }
    } catch (e) {
      set({ phase: "failed", message: errorMessage(e) });
    }
  }, [engine, me, vault0, wallet.signTransaction, stP, setup.submitted]);
  const venueActions: VenueActions = {
    several: rows.filter((r) => r.choosable).length > 1,
    onUse: setChosen,
    ...(inSquadron ? { onSetup: openSetup } : {}),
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

  return (
    <div className="s20" data-testid="s20" ref={rootRef}>
      <KitStyles />
      <style href="opensquadron-s20" precedence="default">{hedgeCss}</style>

      <header className="s20-head">
        <h1 className="os-t-title">{W.title}</h1>
        <p className="os-t-body os-muted">{W.lede}</p>
      </header>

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
                  <span className="os-t-placard">{W.solHeld}</span>
                  {editing ? (
                    <input
                      className="s20-input" inputMode="decimal" autoFocus value={draft} aria-label={W.whatIfLabel}
                      onChange={(e) => setDraft(e.target.value)} onBlur={commitEdit}
                      onKeyDown={(e) => { if (e.key === "Enter") commitEdit(); if (e.key === "Escape") setEditing(false); }}
                    />
                  ) : (
                    <Fig sk={sk} className="s20-held">{sol4(heldSol)}</Fig>
                  )}
                  <Fig sk={sk} className="os-muted os-num">{p ? money(p.exposureUsd) : empty ? money("0") : "$000.00"}</Fig>
                  <span className="s20-plan__end">
                    {whatIf !== null ? <ToneTag tone="machine" glyph={null}>{W.whatIf}</ToneTag> : null}
                    {whatIf !== null ? (
                      <button type="button" className="s20-link" onClick={() => { setWhatIf(null); setEditing(false); }}>{W.reset}</button>
                    ) : (
                      <button type="button" className="s20-link" onClick={startEdit} disabled={!loaded} data-testid="s20-exposure-edit">{W.edit}</button>
                    )}
                  </span>
                </div>
                {empty ? (
                  <div className="s20-plan__body" data-testid="s20-empty">
                    <p className="os-t-heading" style={{ margin: 0 }}>{W.emptyTitle}</p>
                    <p className="os-t-body os-muted" style={{ margin: 0 }}>{W.emptyLine}</p>
                  </div>
                ) : (
                  <div className="s20-plan__body">
                    <div className="s20-between">
                      <span className="os-t-placard os-muted">{W.dragToSet}</span>
                      <span className="os-t-mono os-nowrap">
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
              </div>
            )}
          </section>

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
            {desktop ? <VenueTable rows={rows} pending={markets.isPending} actions={venueActions} /> : <VenueCards rows={rows} pending={markets.isPending} actions={venueActions} />}
          </section>
        </div>

        <div className="s20-col s20-sticky">
          <section className="s20-sec" aria-labelledby="s20-h-result" ref={resultRef}>
            <SectionHead no="04" title={W.secResult} id="s20-h-result" />
            <div className="os-card s20-card s20-res">
              {loadError && !loaded ? (
                // Nothing was read, so no figure is shown: zeros would read as a real result.
                <p className="os-t-body os-muted" style={{ margin: 0 }} data-testid="s20-result-wait">{W.resultWait}</p>
              ) : (<>
              <div>
                <span className="os-t-placard os-muted">{W.shortNotional}</span>
                <div className={sk ? "s20-sk" : undefined}>
                  <MoneyDisplay value={p?.notionalUsd ?? "0"} rounding="halfEven" testId="s20-result-notional" />
                </div>
                <span className="os-t-caption os-muted"><Fig sk={sk} testId="s20-result-venue">{W.atVenue(sizeText, VENUE_NAMES[venue])}</Fig></span>
              </div>
              <dl className="s20-kv os-t-body">
                <dt>{W.collateral}</dt>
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
                <dt>{W.liquidation}</dt>
                <dd data-testid="s20-result-liquidation">
                  <Fig sk={sk || (request !== null && !liq && !quote.isError)} className={liq && !quoteFresh ? "os-faint" : undefined}>
                    {liq && p?.request ? <>{money(liq.price)} <span className="s20-faint">{percent(liq.distancePct, 1, "halfEven", "always")}</span></> : request === null && !sk ? "—" : quote.isError ? "—" : "$000.00 +00.0%"}
                  </Fig>
                </dd>
                <dt>{W.carry}</dt>
                <dd data-testid="s20-result-carry"><Fig sk={sk}>{p?.carryYearUsd ? `${money(p.carryYearUsd.value)} ${W.yearly}` : sk ? `${MINUS}$00.00 ${W.yearly}` : "—"}</Fig></dd>
                <dt>{W.remaining}</dt>
                <dd data-testid="s20-result-remaining"><Fig sk={sk}>{p ? sol4(p.afterSol) : "0.0000 SOL"}</Fig></dd>
              </dl>
              {quote.isError && request !== null ? (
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
                {me === null || (loaded && !member) ? (
                  <div className="s20-block os-t-body" data-testid="s20-watch">{W.watchOnly}</div>
                ) : (
                  <Button tone="primary" wide disabled={!canCreate || empty} onClick={() => void prepare()} testId="s20-create">
                    {p && p.request === null ? W.pickRatio : W.createProposal}
                  </Button>
                )}
                <p className="s20-note os-t-caption">{W.payNote}</p>
              </div>
            </div>
          </section>
        </div>
      </div>

      <section className="s20-sec" aria-labelledby="s20-h-scen">
        <SectionHead no="05" title={W.secScenarios} id="s20-h-scen" action={<span className="os-t-placard os-faint">{W.hedgedOverUnhedged}</span>} />
        <div className="s20-scs" data-testid="s20-scenario" ref={stripRef}>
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

      {!desktop && moved && !createSeen && p ? (
        <div className="s20-dock" data-testid="s20-dock">
          <button type="button" className="s20-dock__sum" onClick={() => resultRef.current?.scrollIntoView({ block: "start" })}>
            {`Short ${money(p.notionalUsd)}`}
          </button>
          {member ? (
            <Button tone="primary" disabled={!canCreate} onClick={() => void prepare()}>{p.request === null ? W.pickRatio : W.createProposal}</Button>
          ) : null}
        </div>
      ) : null}

      <SignSheet state={sign} venue={venue} onClose={closeSign} onConfirm={() => void confirm()} onRetry={() => void prepare()} />
      <SetupSheet state={setup} onClose={closeSetup} onStart={() => void runSetup()} />
      {toast ? <div className="s20-toast os-t-label" role="status" data-testid="s20-toast"><Glyph name="check" />{toast}</div> : null}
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
