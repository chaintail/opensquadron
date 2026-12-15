/**
 * S15 Activity, export and rent reclaim.
 *
 * Design intent: a signer sees what moved, when, for how much and under which signature, takes it
 * out as a file, and gets back the rent that closed proposals still hold. Targets (numeric, mine
 * until an S15 spec exists): at 390 px the Export CSV button top at most 0.20 of the window height,
 * the filter chips at most 0.34, the first row at most 0.52; a row at least 88 px (three lines);
 * at 1280 px a row at least 52 px with the time, title, amount, dollars, signature and label in
 * columns that share their edges; every control at least 44 px touch; amounts, dollars and
 * signatures on one line down to 320 px. One filled action: Export CSV, and the hold in the sheet.
 *
 * Proposal data comes through the hooks of src/data/api. The separate transfer inspector uses
 * the configured RPC pair on demand. Every state is built here: loading (the real
 * rows as stand-ins), empty, empty under filters, error with retry, stale, watch-only (no Reclaim).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Address, PricePoint, ProposalView, Settlement } from "@opensquadron/contracts";
import { Button, Chip, SourceChip, shortKey } from "@opensquadron/ui-web";
import { errorMessage, explorerUrl, IdentityControl, Link, navigate, rateLimit, ReadErrorText, readFailure, useIdentity, useLocation, useParams, useSettings } from "../../app/index.ts";
import { DataProviderRoot, useProposalHistory, useActivityLedger, useSquadron } from "../../data/api/index.ts";
import { useAddressBook } from "../addressbook/store.ts";
import { firstPageFailure, HistoryControls } from "../proposals/HistoryControls.tsx";
import { FRESH_MS, freshLedger, ledgerScope, validLedger } from "./ledger.ts";
import { Resume } from "../overview/Resume.tsx";
import { useLabels } from "./useLabels.ts";
import { download } from "./download.ts";
import { fileName, paymentFileName, paymentsCsv, toCsv, toJson } from "./export.ts";
import { ExportLabels } from "./ExportLabels.tsx";
import { VaultTransfers } from "./VaultTransfers.tsx";
import { RangeExport } from "./RangeExport.tsx";
import { RANGE_LIMIT } from "./range.ts";
import { BatchNotice } from "./BatchNotice.tsx";
import { LabelSheet } from "./LabelSheet.tsx";
import {
  activityRows, applyFilters, batchesToCheck, contactsOf, groupByDay, KIND_FILTERS, KIND_WORD, executedOf, isKeeper, labelsKey, mintsOf, reclaimable, resolveKind, resolveVault, statusWord, titleOf,
  vaultOptions,
} from "./model.ts";
import type { ActivityRow } from "./model.ts";
import { PriceProbe, SettlementProbe } from "./Probes.tsx";
import { ReclaimSheet } from "./ReclaimSheet.tsx";
import type { ReclaimPort } from "./reclaim.ts";
import { ActivityRowView, RentRowView } from "./Rows.tsx";
import { ActivitySkeleton, Frame, Group, LoadingHeader, LoadingRows } from "./Skeleton.tsx";
import { loadReclaimStack } from "./stack.ts";
import type { ReclaimStack } from "./stack.ts";
import { useReclaim } from "./useReclaim.ts";
import type { PendingReclaim } from "./useReclaim.ts";
import { W } from "./words.ts";
import "./activity.css";

/** A clock that ticks every few seconds keeps "Chain 2 min old" honest without redrawing every second. */
function useNow(): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick(n => n + 1), 5000);
    return () => clearInterval(t);
  }, []);
  return Date.now();
}

function useStack(): { stack: ReclaimStack | null; error: string | null; retry: () => void } {
  const { pair } = useSettings();
  const ends = pair.ok ? pair.pair : null;
  const key = ends ? `${ends[0]}|${ends[1]}` : "";
  const [state, setState] = useState<{ key: string; stack: ReclaimStack | null; error: string | null }>({ key: "", stack: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    loadReclaimStack(ends).then(
      (stack) => alive && setState({ key, stack, error: null }),
      (e: unknown) => alive && setState({ key, stack: null, error: errorMessage(e) }),
    );
    return () => {
      alive = false;
    };
    // `ends` is read through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return { stack: state.key === key ? state.stack : null, error: state.key === key ? state.error : null, retry: () => setAttempt((n) => n + 1) };
}

export function ActivityScreen() {
  const params = useParams();
  const multisig = params.multisig ?? "";
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const scope = JSON.stringify([multisig, settings.network, identity.mode,
    identity.mode === "none" ? "" : identity.key, identity.mode === "wallet" ? identity.walletName : ""]);
  const { search } = useLocation();
  const { stack, error, retry } = useStack();
  const relocated = stack?.relocate && stack.relocate.from === multisig ? stack.relocate.to : null;
  useEffect(() => {
    if (relocated) navigate(`/s/${relocated}/activity${search}`, { replace: true });
  }, [relocated, search]);

  if (!stack && !error) return <ActivitySkeleton />;
  if (relocated) return <ActivitySkeleton />;
  const body = <ActivityPage key={scope} multisig={multisig} stack={stack} stackError={error} retryStack={retry} />;
  return stack?.provider ? <DataProviderRoot provider={stack.provider}>{body}</DataProviderRoot> : body;
}

function ErrorBlock({ text, onRetry, inline }: { text: ReactNode; onRetry: () => void; inline?: boolean }) {
  return (
    <div className={inline ? "s15-state s15-state--error s15-state--inline" : "s15-state s15-state--error"} role="alert" data-testid="s15-error">
      <p className="os-t-body">{text}</p>
      <Button small onClick={onRetry} testId="s15-retry">
        {W.tryAgain}
      </Button>
    </div>
  );
}

function ActivityPage({ multisig, stack, stackError, retryStack }: { multisig: string; stack: ReclaimStack | null; stackError: string | null; retryStack: () => void }) {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const { pathname, search } = useLocation();
  const now = useNow();
  const squadron = useSquadron({ multisig });
  const history = useProposalHistory({ multisig });
  const [requested, setRequested] = useState(false);
  const meter = useRef<HTMLDivElement>(null);
  const restoreRead = useRef(false);
  useEffect(() => {
    if (!requested && restoreRead.current) {
      restoreRead.current = false;
      meter.current?.querySelector("button")?.focus();
    }
  }, [requested]);
  // A window can include old open decisions, skip gaps and span different
  // observations. Even the final cursor cannot substitute for a strict read.
  const needAll = requested || (!!history.data && !history.hasNextPage);
  const head = history.firstPage;
  const scope = useMemo(() => squadron.data && head && squadron.data.multisig === multisig
    ? ledgerScope(squadron.data, head.rows) : "", [squadron.data, head, multisig]);
  const checking = history.fetchStatus !== "idle" || squadron.fetchStatus !== "idle";
  const full = useActivityLedger({ multisig }, {
    enabled: needAll && !!scope && !checking,
    scope,
    freshMs: head?.before ? FRESH_MS : 15_000,
  });
  const ledger = useMemo(() => needAll && full.data && validLedger(multisig, full.data)
    ? full.data : undefined, [needAll, multisig, full.data]);
  const progress = full.progress;
  const working = needAll && full.fetchStatus !== "idle";
  const canStop = working && requested && history.hasNextPage && !ledger;
  const progressLabel = progress?.phase === "indexes" ? "Checking proposal numbers"
    : progress?.phase === "transactions" ? "Verifying transactions"
    : "Finishing history checks…";
  const fullFailure = readFailure(full);
  const fullError = needAll && (fullFailure.failed || (!!full.data && !ledger));
  const complete = !!ledger && !fullError;
  // Preserve already opened older rows if a later strict refresh fails.
  const showingLedger = !!ledger;
  const proposals = ledger ?? history.data;
  const browsing = !showingLedger && history.hasNextPage;
  const canSign = identity.mode === "wallet";

  // ---- what the rows need besides the proposals ----
  const [prices, setPrices] = useState<Record<string, readonly PricePoint[] | undefined>>({});
  const [settlements, setSettlements] = useState<Record<string, Settlement | null | undefined>>({});
  const onPrices = useCallback((mint: string, points: readonly PricePoint[] | undefined) => setPrices((p) => (p[mint] === points ? p : { ...p, [mint]: points })), []);
  const onSettlement = useCallback((index: string, s: Settlement | null | undefined) => setSettlements((p) => (p[index] === s ? p : { ...p, [index]: s })), []);
  const { labels, labeling, setLabeling, saveLabel, legacy } = useLabels(labelsKey(settings.network, identity, multisig), multisig);
  const { book } = useAddressBook();

  const executed = useMemo(() => (proposals ? executedOf(proposals) : []), [proposals]);
  const mints = useMemo(() => mintsOf(executed), [executed]);
  const keepers = useMemo(() => executed.filter(isKeeper).map((p) => p.index), [executed]);

  const rows = useMemo<ActivityRow[]>(
    () =>
      proposals && squadron.data
        ? activityRows(proposals, { snapshot: squadron.data, contacts: contactsOf(book.state === "ready" ? book.entries : [], squadron.data.members), prices, settlements, labels })
        : [],
    [proposals, squadron.data, book, prices, settlements, labels],
  );

  // ---- filters ----
  const query = new URLSearchParams(search);
  const kind = resolveKind(query.get("kind"));
  const vaults = useMemo(() => (squadron.data ? vaultOptions(squadron.data) : []), [squadron.data]);
  const vault = squadron.data ? resolveVault(query.get("vault"), squadron.data) : "all";
  const setFilter = (name: "kind" | "vault", value: string) => {
    const next = new URLSearchParams(search);
    if (value === "all") next.delete(name);
    else next.set(name, value);
    const text = next.toString();
    navigate(`${pathname}${text ? `?${text}` : ""}`, { replace: true });
  };
  const [searching, setSearching] = useState(false);
  const [term, setTerm] = useState("");
  const shown = useMemo(() => applyFilters(rows, { kind, vault, search: term }), [rows, kind, vault, term]);
  const batches = useMemo(() => proposals?.filter(p => p.kind === "batch" &&
    (p.status === "approved" || p.status === "cancelled" || p.status === "executed")) ?? [], [proposals]);
  const pendingBatches = useMemo(() => batchesToCheck(batches, { kind, vault, search: term }), [batches, kind, vault, term]);
  const batchOnly = pendingBatches.length > 0 && shown.length === 0;
  const filtered = kind !== "all" || vault !== "all" || term.trim() !== "";
  const resetFilters = () => {
    const next = new URLSearchParams(search);
    next.delete("kind");
    next.delete("vault");
    setTerm("");
    setSearching(false);
    navigate(next.size ? `${pathname}?${next}` : pathname, { replace: true });
  };
  const today = new Date(now).setHours(0, 0, 0, 0);

  // ---- rent ----
  const [reclaiming, setReclaiming] = useState<string | null>(null);
  const reclaimOpener = useRef<HTMLButtonElement | null>(null);
  const [reclaimed, setReclaimed] = useState<ReadonlySet<string>>(new Set());
  const [pendingReclaim, setPendingReclaim] = useState<Record<string, PendingReclaim>>({});
  const signerKey = identity.mode === "wallet" ? identity.key : null;
  useEffect(() => {
    setPendingReclaim({});
  }, [multisig, signerKey]);
  const setPendingReclaimFor = useCallback((index: string, next: PendingReclaim | null) => {
    setPendingReclaim((prev) => {
      if (next === null) {
        if (!(index in prev)) return prev;
        const copy = { ...prev };
        delete copy[index];
        return copy;
      }
      return { ...prev, [index]: next };
    });
  }, []);
  const queries = useQueryClient();
  const rent = useMemo(() => (ledger && squadron.data ? reclaimable(ledger, squadron.data) : []), [ledger, squadron.data]);

  const nameOf = useCallback(
    (key: Address): string => {
      const vaultName = squadron.data?.vaults.find((v) => v.address === key);
      if (vaultName) return vaultName.name ?? W.vault(vaultName.index);
      return squadron.data?.members.find((m) => m.key === key)?.label ?? shortKey(key);
    },
    [squadron.data],
  );
  const explorer = useCallback((k: "tx" | "address", value: string) => explorerUrl(settings, k, value), [settings]);

  // The local day changes a header. Ticks and scan progress should leave the list alone.
  const renderedRows = useMemo(() =>
    groupByDay(shown, today).flatMap((d) => [
      <li key={`h-${d.key}`} className="s15-dayhead os-t-placard" role="presentation" data-testid="s15-day">
        {d.header}
      </li>,
      ...d.rows.map((row) => (
        <ActivityRowView key={row.index} row={row} multisig={multisig} explorer={explorer} onLabel={setLabeling} />
      )),
    ]), [shown, today, multisig, explorer, setLabeling]);

  // ---- states ----
  const loading = squadron.isPending || (!showingLedger && history.isPending);
  const squadronFailure = readFailure(squadron);
  const proposalsFailure = firstPageFailure(history);
  const shownFailure = squadronFailure.failed ? squadronFailure : proposalsFailure;
  const wrongSquadron = !!squadron.data && squadron.data.multisig !== multisig;
  const readFailed = squadronFailure.failed || proposalsFailure.failed;
  // A rate-limited first read waiting for its automatic retry shows the wait instead of the skeleton.
  const failed = wrongSquadron || ((!loading || shownFailure.retrying) && readFailed && !(squadron.data && proposals));
  const refetchFailed = !loading && !failed && readFailed;
  const retry = () => {
    setConsent(undefined);
    void squadron.refetch({ cancelRefetch: false });
    if (!showingLedger || proposalsFailure.failed) void history.refetch({ cancelRefetch: false });
    if (needAll) void full.refetch({ cancelRefetch: false });
  };
  const requestHistory = () => {
    if (needAll) {
      retry();
      return;
    }
    // The user can leave the first page open indefinitely. Let stale scope reads
    // settle before starting a long scan so one click can unlock exports.
    const at = Date.now();
    if (readFailed || !freshLedger(at, squadron.dataUpdatedAt, history.firstPageAt) ||
        at - Math.min(squadron.dataUpdatedAt, history.firstPageAt) > 15_000) {
      void squadron.refetch({ cancelRefetch: false });
      void history.refetch({ cancelRefetch: false });
    }
    setRequested(true);
  };
  const ready = !loading && !failed && squadron.data !== undefined && proposals !== undefined;
  const showFilters = ready && (rows.length > 0 || browsing || filtered || batches.length > 0);
  const batchScope = ready && (pendingBatches.length > 0 || shown.some(row => row.kind === "batch"));
  const proposalAt = showingLedger ? full.requestedAt : history.firstPageAt;
  const updatedAt = Math.min(squadron.dataUpdatedAt, proposalAt);
  const old = ready && !freshLedger(now, squadron.dataUpdatedAt, proposalAt);
  const verified = complete && !readFailed && !old;
  const canUseLedger = ready && verified && !checking && full.fetchStatus === "idle";
  const slowRead = complete && !checking && !working && full.dataUpdatedAt - full.requestedAt > FRESH_MS;
  const lastRenewed = useRef(0);
  const refreshGroup = squadron.refetch;
  useEffect(() => {
    // Backoff can leave an otherwise current full read paired with an expired
    // group. Refresh that observation once. A change of scope invalidates this
    // ledger in useActivityLedger, without assigning new dates to any rows.
    if (!ready || !complete || readFailed || checking || working ||
        lastRenewed.current === full.requestedAt ||
        full.dataUpdatedAt - squadron.dataUpdatedAt <= FRESH_MS ||
        !freshLedger(Date.now(), full.requestedAt, full.requestedAt)) return;
    lastRenewed.current = full.requestedAt;
    void refreshGroup({ cancelRefetch: false });
  }, [ready, complete, readFailed, checking, working, full.requestedAt, full.dataUpdatedAt, squadron.dataUpdatedAt, refreshGroup]);
  // The age chip ticks less often than a click. Recheck at the actual action.
  function readyForAction() {
    if (!canUseLedger) return false;
    if (freshLedger(Date.now(), squadron.dataUpdatedAt, proposalAt)) return true;
    retry();
    return false;
  }
  // Bind permission to this read, selection and local names. Moving away and back
  // creates a new context even when the old filters or labels are restored.
  type Report = "activity" | "payments";
  const exportScope = useMemo(() => ({}), [scope, canUseLedger, proposalAt, full.dataUpdatedAt, kind, vault, term, labels, book]);
  const [consent, setConsent] = useState<{ scope: object; report: Report }>();
  const included = consent?.scope === exportScope ? consent.report : undefined;
  const choose = (report: Report) => (selected: boolean) => setConsent(selected ? { scope: exportScope, report } : undefined);
  function exportAs(format: "csv" | "json" | "payments") {
    if (!readyForAction() || !shown.length) return;
    const report = format === "payments" ? "payments" : "activity";
    const options = { includeLabels: included === report };
    if (included && !options.includeLabels) setConsent(undefined);
    if (format === "payments") download(paymentFileName(multisig), "text/csv", paymentsCsv(shown, options));
    else if (format === "csv") download(fileName(multisig, format), "text/csv", toCsv(shown, options));
    else download(fileName(multisig, format), "application/json", toJson(multisig, shown, options));
  }

  // A sheet already underway checks the exact proposal separately. Keep it
  // mounted when its successful close invalidates the list queries.
  const rentTarget = reclaiming ? (ledger?.find((p) => p.index === reclaiming) ?? null) : null;

  const title = useRef<HTMLHeadingElement>(null);
  const returnFromRetry = useRef(false);
  const retryRead = () => {
    returnFromRetry.current = true;
    retry();
  };
  useEffect(() => {
    if (!returnFromRetry.current || checking || loading) return;
    returnFromRetry.current = false;
    // Only recover lost focus. A member may already be using the saved checks.
    if (document.activeElement !== document.body || !title.current) return;
    const button = title.current.closest(".s15-page")?.querySelector<HTMLButtonElement>(".s15-state--error button");
    (button ?? title.current).focus();
  }, [checking, loading, failed, refetchFailed]);

  // Resume keeps its place in Frame so an open lookup survives the first successful read.
  if (loading && !failed) return (
    <Frame busy>
      <LoadingHeader />
      <Resume multisig={multisig} />
      <LoadingRows />
    </Frame>
  );

  return (
    <Frame>
      <header className="s15-head">
        <div className="s15-export-heading">
          <h1 ref={title} tabIndex={-1} id="s15-title" className="s15-title os-t-title">{W.title}</h1>
          {shown.length > 0 ? <ExportLabels id="s15-export-labels" disabled={!canUseLedger}
            checked={included === "activity"} onChange={choose("activity")} /> : null}
        </div>
        <div className="s15-actions">
          <Button tone="primary" glyph="down" onClick={() => exportAs("csv")} disabled={!canUseLedger || shown.length === 0} aria-describedby={batchScope ? "s15-batch-export-scope" : undefined} testId="s15-export-csv">
            {W.exportCsv}
          </Button>
          <Button onClick={() => exportAs("json")} disabled={!canUseLedger || shown.length === 0} aria-describedby={batchScope ? "s15-batch-export-scope" : undefined} testId="s15-export-json">
            {W.exportJson}
          </Button>
        </div>
      </header>

      <Resume multisig={multisig} />
      {showFilters ? (
        <div className="s15-filters">
          <div className="s15-chips" role="group" aria-label={W.filterKind} data-testid="s15-kind">
            {KIND_FILTERS.filter((k) => k !== "all" && (k !== "batch" || batches.length > 0 || kind === k)).map((k) => (
              <Chip key={k} pressed={kind === k} onClick={() => setFilter("kind", kind === k ? "all" : k)} testId={`s15-kind-${k}`}>
                {KIND_WORD[k]}
              </Chip>
            ))}
          </div>
          {vaults.length > 1 ? (
            <div className="s15-chips" role="group" aria-label={W.filterVault} data-testid="s15-vault">
              {vaults.map((v) => (
                <Chip key={v.index} pressed={vault === v.index} onClick={() => setFilter("vault", vault === v.index ? "all" : String(v.index))} testId={`s15-vault-${v.index}`}>
                  {v.label}
                </Chip>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Keep keyboard and touch targets ahead of the changing count and optional reports. */}
      <div className="s15-meta">
        {showFilters ? (
          <button
            type="button"
            className="s15-find os-t-caption"
            data-testid="s15-find"
            aria-expanded={searching}
            onClick={() => { setSearching(!searching); setTerm(""); }}
          >
            {searching ? "Close search" : "Search"}
          </button>
        ) : null}
        {squadron.data && !squadronFailure.failed && !wrongSquadron ? (
          <VaultTransfers snapshot={squadron.data} multisig={multisig} filter={vault} />
        ) : null}
        {squadron.data && !wrongSquadron && /^[1-9]\d{0,19}$/.test(squadron.data.transactionIndex)
          && (BigInt(squadron.data.transactionIndex) >= RANGE_LIMIT || head?.before || fullError || proposalsFailure.failed) ? (
          <RangeExport onOpen={() => setConsent(undefined)} snapshot={squadron.data} observedAt={squadron.dataUpdatedAt} failed={squadronFailure.failed}
            checking={squadron.fetchStatus !== "idle"} head={scope} network={settings.network} labels={labels} />
        ) : null}
        {showFilters ? (
          <>
            <span role="status" className="s15-meta__count os-t-caption" data-testid="s15-count">{batchOnly
              ? "No fully executed proposals shown" : verified ? W.count(shown.length, rows.length) : W.loaded(shown.length, rows.length)}</span>
            {canUseLedger && shown.some(row => row.payments?.length) ? (
              <div className="s15-payment-export">
                <button type="button" className="s15-find os-t-caption" data-testid="s15-export-payments"
                  aria-label="Download payments CSV, one row per transfer in these results" onClick={() => exportAs("payments")}>
                  Payments CSV
                </button>
                <ExportLabels id="s15-export-payment-labels" checked={included === "payments"} onChange={choose("payments")} />
              </div>
            ) : null}
            {filtered ? (
              <Button small onClick={resetFilters} testId="s15-clear">
                {W.showAll}
              </Button>
            ) : null}
            {searching ? (
              <input
                className="s15-input s15-search os-t-body"
                data-testid="s15-search"
                aria-label="Search activity by proposal number, amount, label, token, address or signature"
                type="search"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                maxLength={160}
                placeholder="Proposal, label, token or address"
                value={term}
                onChange={(event) => setTerm(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setTerm("");
                    setSearching(false);
                    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".s15-find")?.focus();
                  }
                }}
              />
            ) : null}
            {canUseLedger && filtered && shown.length > 0 ? <span className="s15-meta__note os-t-caption os-faint">{W.exportNote}</span> : null}
          </>
        ) : null}
      </div>
      {old || (showingLedger && head?.before) ? (
        <div className="s15-age" data-testid={old ? "s15-stale" : "s15-observed"}>
          <SourceChip reading={{ source: "chain", observedAt: updatedAt, stale: false }} now={now} freshMs={FRESH_MS}
            testId={old ? "s15-age" : "s15-observed-age"} />
          <Button small disabled={checking || full.isFetching} onClick={retry} testId="s15-refresh">
            {W.refresh}
          </Button>
        </div>
      ) : null}

      {failed ? (
        <ErrorBlock text={wrongSquadron ? "The activity read returned a different squadron." : <ReadErrorText error={shownFailure.error} retrying={shownFailure.retrying} fallback={W.readError} />} onRetry={retryRead} />
      ) : (
        <>
          {refetchFailed ? <ErrorBlock
              text={rateLimit(shownFailure.error)
                ? <><ReadErrorText error={shownFailure.error} retrying={shownFailure.retrying} fallback={W.refreshFailed} /> {W.showingBefore}</>
                : W.refreshFailed}
              onRetry={retryRead}
              inline
            /> : null}
          {browsing && <HistoryControls query={history} screen="s15" onRefresh={retry} />}
          {slowRead && <p role="status" className="s15-ledger os-t-body-small" data-testid="s15-slow-history">
            This check took over a minute. You can browse the results. Refresh before exporting or checking rent.
          </p>}
          {(!complete || working) && <div ref={meter} className="s15-ledger os-t-body-small" data-testid="s15-ledger">
            {fullError && !(working && progress) ? <span role="alert">
              <ReadErrorText error={fullFailure.error} retrying={fullFailure.retrying} fallback="Couldn’t verify the full history." />
              {showingLedger ? " Showing the previous read." : ""} Full exports and rent checks are paused.
            </span> : working && progress ? (
              <div className="s15-work" data-testid="s15-history-progress">
                <span role="status">{progressLabel}</span>
                {progress.phase !== "final" && <>
                  <progress aria-label={progressLabel} max={progress.total} value={progress.checked} />
                  <span className="os-t-caption">{progress.checked.toLocaleString("en-US")} of {progress.total.toLocaleString("en-US")}</span>
                </>}
              </div>
            ) : <span role="status">
              {needAll ? "Checking full history for exports and rent…" : "Full exports and rent checks need the full history."}
            </span>}
            {canStop && <Button small testId="s15-stop-history" onClick={() => {
              restoreRead.current = true;
              setRequested(false);
              void full.stop();
            }}>Stop checking</Button>}
            {(!needAll || (fullError && !working)) && <Button small disabled={full.isFetching}
              testId="s15-read-all" onClick={requestHistory}>
              {needAll ? "Retry full history" : "Read full history"}
            </Button>}
          </div>}
          {batchScope && <BatchNotice pending={pendingBatches} />}
          {batchOnly ? null : rows.length === 0 && !filtered ? (
            <div className="s15-state" data-testid="s15-empty">
              <h2 className="os-t-heading">{verified ? W.emptyTitle : "No executions in the loaded history"}</h2>
              <p className="os-t-body os-muted">{W.emptyLine}</p>
              <Link to={`/s/${encodeURIComponent(multisig)}/proposals`} className="os-btn os-btn--secondary os-btn--small s15-link" data-testid="s15-empty-action">
                {W.emptyAction}
              </Link>
            </div>
          ) : shown.length === 0 ? (
            <div className="s15-state" data-testid="s15-empty-filtered">
              <h2 className="os-t-heading">{verified ? W.emptyFilteredTitle : "No matching executions loaded"}</h2>
              <p className="os-t-body os-muted">{verified ? W.emptyFilteredLine : "Clear the filters to see the loaded executions."}</p>
              <Button
                small
                onClick={resetFilters}
                testId="s15-show-all"
              >
                {W.showAll}
              </Button>
            </div>
          ) : (
            <div className="s15-group">
              <ul className="s15-list" aria-label={W.executions} data-testid="s15-list">
                {renderedRows}
              </ul>
            </div>
          )}

          {browsing && shown.length > 10 && <HistoryControls query={history} screen="s15" end />}
          {canUseLedger ? (
            <Group title={W.rentTitle} id="s15-rent-head">
              {squadron.data?.rentCollector === null ? (
                <p className="s15-note os-t-body" data-testid="s15-rent-none">{W.rentNoCollector}</p>
              ) : rent.length === 0 ? (
                <p className="s15-note os-t-body" data-testid="s15-rent-empty">{batches.length > 0
                  ? "No eligible rent to reclaim here. Batch rent can’t be reclaimed in this app." : W.rentNone}</p>
              ) : (
                <>
                  <p className="s15-note os-t-body" data-testid="s15-rent-line">
                    {W.rentLine(squadron.data?.rentCollector ? nameOf(squadron.data.rentCollector) : "")}
                  </p>
                  {canSign ? null : <p className="s15-note os-t-caption os-faint" data-testid="s15-rent-watch">{W.rentWatch}</p>}
                  <ul className="s15-rent" data-testid="s15-rent">
                    {rent.map((p) => (
                      <RentRowView
                        key={p.index}
                        index={p.index}
                        name={titleOf(p)}
                        status={statusWord(p)}
                        reclaimed={reclaimed.has(p.index)}
                        canSign={canSign}
                        onReclaim={button => {
                          if (!readyForAction()) return;
                          reclaimOpener.current = button;
                          setReclaiming(p.index);
                        }}
                      />
                    ))}
                  </ul>
                </>
              )}
            </Group>
          ) : null}
        </>
      )}

      {mints.map((m) => (
        <PriceProbe key={m} mint={m} onPrices={onPrices} />
      ))}
      {keepers.map((i) => (
        <SettlementProbe key={i} multisig={multisig} index={i} onSettlement={onSettlement} />
      ))}

      <LabelSheet
        open={labeling !== null}
        index={labeling?.index ?? ""}
        title={labeling?.title ?? ""}
        initial={labeling?.label ?? ""}
        legacy={legacy}
        onSave={saveLabel}
        onClose={() => setLabeling(null)}
      />
      <SheetHost
        key={reclaiming ?? "none"}
        port={stack?.port ?? null}
        stackError={stackError}
        retryStack={retryStack}
        multisig={multisig}
        proposal={rentTarget}
        pendingByIndex={pendingReclaim}
        onPendingChange={setPendingReclaimFor}
        nameOf={nameOf}
        explorer={explorer}
        onClose={() => {
          const button = reclaimOpener.current;
          setReclaiming(null);
          requestAnimationFrame(() => {
            if (button?.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true });
          });
        }}
        onSettled={(index) => {
          setPendingReclaimFor(index, null);
          setReclaimed((s) => new Set(s).add(index));
          void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] });
        }}
      />
    </Frame>
  );
}

function SheetHost({ port, stackError, retryStack, multisig, proposal, pendingByIndex, onPendingChange, nameOf, explorer, onClose, onSettled }: {
  port: ReclaimPort | null; stackError: string | null; retryStack: () => void; multisig: string; proposal: ProposalView | null;
  pendingByIndex: Record<string, PendingReclaim>; onPendingChange: (index: string, pending: PendingReclaim | null) => void;
  nameOf: (key: Address) => string; explorer: (kind: "tx" | "address", value: string) => string; onClose: () => void; onSettled: (index: string) => void;
}) {
  // Keep the last target while the sheet animates out.
  const [last, setLast] = useState<ProposalView | null>(proposal);
  useEffect(() => {
    if (proposal) setLast(proposal);
  }, [proposal]);
  const shown = proposal ?? last;
  if (!shown) return null;
  return (
    <SheetFlow
      key={shown.index}
      port={port}
      stackError={stackError}
      retryStack={retryStack}
      multisig={multisig}
      proposal={shown}
      pending={pendingByIndex[shown.index] ?? null}
      onPendingChange={(p) => onPendingChange(shown.index, p)}
      open={proposal !== null}
      nameOf={nameOf}
      explorer={explorer}
      onClose={onClose}
      onSettled={onSettled}
    />
  );
}

function SheetFlow({ port, stackError, retryStack, multisig, proposal, pending, onPendingChange, open, nameOf, explorer, onClose, onSettled }: {
  port: ReclaimPort | null; stackError: string | null; retryStack: () => void; multisig: string; proposal: ProposalView;
  pending: PendingReclaim | null; onPendingChange: (pending: PendingReclaim | null) => void; open: boolean;
  nameOf: (key: Address) => string; explorer: (kind: "tx" | "address", value: string) => string; onClose: () => void; onSettled: (index: string) => void;
}) {
  const { identity } = useIdentity();
  const { connection } = useSettings();
  const signer = identity.mode === "wallet" ? { key: identity.key, wallet: identity.walletName } : null;
  const { phase, confirm, retry } = useReclaim({
    port: open ? port : null,
    settings: connection,
    multisig,
    index: proposal.index,
    signer: signer?.key ?? null,
    pending,
    onPendingChange,
    onSettled: () => onSettled(proposal.index),
  });
  // A stack that could not load (no second endpoint) is shown as the error of the read.
  const shownPhase = stackError && signer ? ({ p: "error", message: stackError } as const) : phase;
  return (
    <ReclaimSheet
      open={open}
      index={proposal.index}
      fallbackTitle={titleOf(proposal)}
      phase={shownPhase}
      signer={signer}
      nameOf={nameOf}
      explorer={explorer}
      onConfirm={() => void confirm()}
      onRetry={stackError ? retryStack : retry}
      onClose={onClose}
      connect={<IdentityControl />}
    />
  );
}

