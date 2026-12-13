import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Button, Sheet, shortKey } from "@opensquadron/ui-web";
import { ReadErrorText } from "../../app/index.ts";
import type { Network } from "../../app/settings.ts";
import { useReadActivityGroup, useReadActivityRange } from "../../data/api/index.ts";
import { ExportLabels } from "./ExportLabels.tsx";
import { download } from "./download.ts";
import { freshLedger, ledgerScope } from "./ledger.ts";
import {
  moveRange, newestBounds, rangeCsv, rangeFile, rangeFresh, rangeProblem, rangeReport, withRangeLabels,
  type Bounds, type RangeReport, type RangeTimes,
} from "./range.ts";

interface Props {
  snapshot: SquadronSnapshot;
  observedAt: number;
  failed: boolean;
  checking: boolean;
  head: string;
  network: Network;
  labels: Readonly<Record<string, string | undefined>>;
  onOpen: () => void;
}

type Result = { report: RangeReport; times: RangeTimes };
type Status = { kind: "checking" | "refreshing" | "refreshed" } | { kind: "cancelled"; refresh: boolean } | { kind: "error"; reason?: unknown; message: string }
  | { kind: "ready"; result: Result };

const groupKey = (s: SquadronSnapshot) => JSON.stringify([ledgerScope(s, []), s.spendingLimits]);
const expired = "This check expired. Check the range again before downloading.";
const tooSlow = "The check took over a minute. Try fewer proposal numbers.";

function CheckRange({ snapshot: base, network, labels, observedAt, failed, checking, head }: Props) {
  const read = useReadActivityRange();
  const group = useReadActivityGroup();
  // An explicit recovery is local to this sheet. Publishing it as a normal
  // squadron refetch could restart a failed archive scan behind the sheet.
  const initialKey = groupKey(base);
  const original = useMemo(() => ({}), [initialKey, head, read, group, failed, network, labels]);
  const observation = useMemo(() => ({}), [original, observedAt, base.slot]);
  const [replacement, setReplacement] = useState<{ observation: object; snapshot: SquadronSnapshot; at: number }>();
  const selected = replacement?.observation === observation ? replacement : undefined;
  const snapshot = selected?.snapshot ?? base;
  const source = selected ?? original;
  const { multisig, transactionIndex: highest } = snapshot;
  const [bounds, setBounds] = useState(() => newestBounds(highest));
  const input = { ...bounds, multisig, highest };
  const problem = rangeProblem(input);
  const active = useRef<AbortController | null>(null);
  // A switch away and back must discard the old result. Seeing a later slot
  // alone never renews an existing check.
  const key = groupKey(snapshot);
  const [outcome, setOutcome] = useState<{ source: object; status: Status }>();
  const status: Status | undefined = !outcome ? undefined : outcome.source === source ? outcome.status
    : { kind: "error", message: "Activity changed. Check the numbers again." };
  const busy = status?.kind === "checking";
  const refreshing = status?.kind === "refreshing";
  const ready = status?.kind === "ready" ? status.result : undefined;
  const exportScope = useMemo(() => ({}), [ready, checking]);
  const [consent, setConsent] = useState<object>();
  const summary = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [source]);
  useLayoutEffect(() => { if (ready) summary.current?.focus(); }, [ready]);
  useLayoutEffect(() => {
    if (status?.kind === "refreshed" || status?.kind === "cancelled")
      form.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
  }, [status?.kind]);

  function reset(next?: Bounds) {
    active.current?.abort();
    active.current = null;
    if (next) setBounds(next);
    setOutcome(next ? undefined : { source, status: { kind: "cancelled", refresh: refreshing } });
  }
  async function check(refresh = false) {
    if ((!refresh && problem) || active.current || checking) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setOutcome({ source, status: { kind: refresh ? "refreshing" : "checking" } });
    const fail = (message: string, reason?: unknown) => {
      if (!signal.aborted) setOutcome({ source, status: { kind: "error", message, reason } });
    };
    let groupAt = selected?.at ?? observedAt;
    let current = snapshot;
    async function renew() {
      // A normal group refetch can restart a failed full ledger scan. This
      // observation is independent, never a way to unlock full-ledger actions.
      groupAt = Date.now();
      const fresh = await group(multisig, signal);
      signal.throwIfAborted();
      if (fresh.slot < current.slot || groupKey(fresh) !== key || !freshLedger(Date.now(), groupAt, groupAt)) return false;
      current = fresh;
      return true;
    }
    const changed = "The squadron changed or couldn’t be checked. Refresh it here to keep your numbers.";
    try {
      if (refresh) {
        const at = Date.now();
        const fresh = await group(multisig, signal);
        signal.throwIfAborted();
        if (fresh.slot < snapshot.slot || fresh.createKey !== snapshot.createKey ||
            BigInt(fresh.transactionIndex) < BigInt(highest) || !freshLedger(Date.now(), at, at)) {
          return fail("The squadron read was inconsistent or too old. Check your data sources before retrying.");
        }
        const next = { observation, snapshot: fresh, at };
        setReplacement(next);
        setOutcome({ source: next, status: { kind: "refreshed" } });
        return;
      }
      if (((failed && !selected) || !freshLedger(Date.now(), groupAt, groupAt)) && !await renew()) return fail(changed);
      // A renewal after the check may be later than its first proposal, so
      // compare receipt slots to the group observed before scanning.
      const atStart = current;
      const startedAt = Date.now();
      const rows = await read(input, signal);
      signal.throwIfAborted();
      if (!freshLedger(Date.now(), startedAt, startedAt)) return fail(tooSlow);
      if (!freshLedger(Date.now(), groupAt, startedAt) && !await renew()) return fail(changed);
      const times = { groupAt, startedAt, checkedAt: Date.now() };
      if (!rangeFresh(times.checkedAt, times)) return fail(tooSlow);
      const report = rangeReport(input, rows, atStart, network, times);
      if (!rangeFresh(Date.now(), times)) return fail(tooSlow);
      setOutcome({ source, status: { kind: "ready", result: { report, times } } });
    } catch (reason) {
      fail(refresh ? "Couldn’t refresh the squadron. Check your data sources before retrying."
        : "Couldn’t verify every number with both sources. Try a smaller range or refresh the squadron.", reason);
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function save(ext: "csv" | "json") {
    if (!ready || checking) return;
    const { times } = ready;
    const report = consent === exportScope ? withRangeLabels(ready.report, snapshot, labels) : ready.report;
    const text = ext === "csv" ? rangeCsv(report) : JSON.stringify(report, null, 2) + "\n";
    if (!rangeFresh(Date.now(), times)) {
      setOutcome({ source, status: { kind: "error", message: expired } });
      return;
    }
    download(rangeFile(report, ext), ext === "csv" ? "text/csv" : "application/json", text);
  }

  const scope = ready?.report.scope;
  return (
    <form ref={form} className="s15-form s15-range" onSubmit={e => { e.preventDefault(); void check(); }}>
      <p className="os-t-caption">{network === "devnet" ? "Devnet" : "Mainnet"} · {shortKey(multisig)} · All vaults · No filters</p>
      <p>Check up to 500 proposal numbers, including both ends. Numbers don’t tell you when proposals executed.</p>
      <div className="s15-range__bounds">
        {(["from", "to"] as const).map(k => (
          <label key={k} className="s15-field os-t-label">
            {k === "from" ? "First proposal number" : "Last proposal number"}
            <input className="s15-input os-t-body" type="text" inputMode="numeric" autoComplete="off"
              value={bounds[k]} data-testid={`s15-range-${k}`} onChange={e => reset({ ...bounds, [k]: e.target.value })}
              aria-invalid={!!problem} aria-describedby="s15-range-hint" />
          </label>
        ))}
      </div>
      <p id="s15-range-hint" className="os-t-caption" aria-live="polite">
        {problem ?? `Latest #${highest} · ${String(BigInt(bounds.to) - BigInt(bounds.from) + 1n)} selected`}
      </p>
      <div className="s15-transfer-actions">
        {(["earlier", "later", "newest"] as const).map(step => {
          const next = moveRange(input, step);
          return <Button key={step} small disabled={!next || (next.from === bounds.from && next.to === bounds.to)}
            onClick={() => next && reset(next)}>{{ earlier: "Earlier", later: "Later", newest: "Newest" }[step]}</Button>;
        })}
      </div>
      {/* Cancel turns this same focused control back into a submit button.
          Prevent its compatibility click from submitting the form again. */}
      {status?.kind === "refreshed" && <p role="status">
        Squadron refreshed for this range. Threshold {snapshot.threshold} · Latest #{highest}. Check the range again.
      </p>}
      <Button type={busy ? "button" : "submit"} disabled={!busy && (!!problem || checking || refreshing)} tone={busy ? "line" : "primary"}
        onClick={busy ? event => { event.preventDefault(); reset(); } : undefined} testId="s15-range-check">
        {busy ? "Cancel check" : status ? "Check again" : "Check range"}
      </Button>
      {busy ? <p role="status">Checking each number with both sources…</p> : null}
      {status?.kind === "cancelled" ? <p role="status">{status.refresh ? "Refresh cancelled." : "Check cancelled."}</p> : null}
      {status?.kind === "error" ? <p role="alert"><ReadErrorText error={status.reason} fallback={status.message} /></p> : null}
      {status?.kind === "error" || refreshing ? (
        <Button testId="s15-range-refresh" disabled={!refreshing && checking}
          onClick={() => refreshing ? reset() : void check(true)}>
          {refreshing ? "Cancel refresh" : "Refresh squadron"}
        </Button>
      ) : null}
      {ready && scope ? (
        <section className="s15-transfer-record" data-testid="s15-range-preview">
          <h3 ref={summary} tabIndex={-1} className="os-t-label">{scope.indexes_checked} checked · {scope.absent_accounts} absent</h3>
          <p>{scope.retained_proposals} retained · {scope.executed_proposals} fully executed</p>
          {scope.absent_accounts ? <p className="os-t-caption">Absent accounts may have closed. Their past activity is unknown.</p> : null}
          {scope.batch_headers ? <p className="os-t-caption">Batches show status only. Individual items may have executed earlier.</p> : null}
          {ready.report.rows.some(row => row.action_details) &&
            <p className="os-t-caption">Some proposals have several actions. Read the ordered action details in the file before totaling amounts.</p>}
          <p className="os-t-caption">Checked <time dateTime={scope.checked_at}>{new Date(ready.times.checkedAt).toLocaleTimeString()}</time>. Prices and settlement aren’t checked.</p>
          {!rangeFresh(Date.now(), ready.times) ? <p role="status">{expired}</p> :
            <>
              <ExportLabels id="s15-range-labels" checked={consent === exportScope} disabled={checking}
                onChange={selected => setConsent(selected ? exportScope : undefined)} />
              <div className="s15-form__row">
                <Button onClick={() => save("csv")} disabled={checking} testId="s15-range-csv">Range CSV</Button>
                <Button onClick={() => save("json")} disabled={checking} testId="s15-range-json">Range JSON</Button>
              </div>
            </>}
        </section>
      ) : null}
    </form>
  );
}

export function RangeExport(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="s15-find os-t-caption" type="button" aria-haspopup="dialog" aria-expanded={open}
        data-testid="s15-range-open" onClick={() => { props.onOpen(); setOpen(true); }}>Export a range</button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Export a range" label="Export a range" testId="s15-range">
        {open ? <CheckRange {...props} /> : null}
      </Sheet>
    </>
  );
}
