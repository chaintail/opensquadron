import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { Button } from "@opensquadron/ui-web";
import { Link, ReadErrorText, useSettings } from "../../app/index.ts";
import { amountText } from "../members/model.ts";
import { PERIODS } from "./model.ts";
import { checkPeriod, PeriodError, type PeriodResult } from "./period.ts";

export interface PeriodSource {
  snapshot: SquadronSnapshot;
  refresh: () => void;
  revision: string;
  blocked: boolean;
}

const eastern = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  second: "2-digit", timeZone: "America/New_York", timeZoneName: "short",
});
const date = (seconds: bigint | number) => eastern.format(Number(seconds) * 1000);

function Outcome({ item, result }: { item: SpendingLimitView; result: PeriodResult }) {
  const [first, last] = result.checked;
  return <div className="s31-details os-t-body-small" data-testid="s31-cap-result">
    <div className="sx-row">
      <span>Cap before the next use</span>
      <strong>{amountText(item.mint, result.capBeforeUse)}</strong>
    </div>
    {item.mint !== "SOL" && <p>Token mint<span dir="ltr" className="s31-key os-t-mono-small">{item.mint}</span></p>}
    {result.firstEligible === null ?
      <p>{result.capBeforeUse === "0" ? "This one-time cap is exhausted." : "One-time cap."} It never resets.</p> : <>
      <p>{result.resets ? "A successful use would reset the cap first. Unspent amounts don’t carry over."
        : "No reset yet. The recorded amount still applies."}</p>
      <p className="os-t-caption">Recorded period start · {date(result.lastReset)}<br />
        Earliest reset on use · {date(result.firstEligible)} (more than {PERIODS[item.period].label} later)</p>
    </>}
    <p className="os-t-caption">Both chain clocks · {date(first)}{first !== last && <> and {date(last)}</>}</p>
    <p className="os-t-caption">This checks only the cap at the time shown. It doesn’t verify vault funds, authorize a payment or simulate one.</p>
  </div>;
}

type Status = "checking" | "expired" | "cancelled" | PeriodError | PeriodResult;

export function PeriodCheck({ source, item, index }: {
  source: PeriodSource; item: SpendingLimitView; index: number;
}) {
  const { settings } = useSettings();
  const { snapshot, revision, blocked } = source;
  const scope = useMemo(() => ({ settings, snapshot, item }), [settings, snapshot, item, revision, blocked]);
  const [read, setRead] = useState<{ scope: typeof scope; status: Status }>();
  const status = read?.scope === scope ? read.status : undefined;
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [scope]);

  const result = typeof status === "object" && !(status instanceof PeriodError) ? status : undefined;
  useLayoutEffect(() => {
    if (!result) return;
    const expire = () => setRead({ scope, status: "expired" });
    const due = result.expiresAt - Date.now();
    if (due <= 0) { expire(); return; }
    const timer = setTimeout(expire, due);
    const check = () => { if (Date.now() >= result.expiresAt) expire(); };
    document.addEventListener("visibilitychange", check);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", check); };
  }, [scope, result]);

  const check = () => {
    if (blocked) return;
    if (active.current) {
      active.current.abort();
      active.current = null;
      setRead({ scope, status: "cancelled" });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setRead({ scope, status: "checking" });
    const finish = (status: Status) => {
      if (controller.signal.aborted || active.current !== controller) return;
      active.current = null;
      setRead({ scope, status });
    };
    void checkPeriod(settings, snapshot, item, controller.signal).then(finish, error =>
      finish(error instanceof PeriodError ? error : new PeriodError("unavailable")));
  };
  const error = status instanceof PeriodError ? status : null;
  const refresh = error && ["changed", "missing", "invalid"].includes(error.reason);
  const label = status === "checking" ? "Cancel check" : refresh ? "Refresh list"
    : status ? "Check again" : item.period === "oneTime" ? "Check cap" : "Check period";
  return <div className="s31-meter" data-testid={`s31-period-${index}`}>
    <div className="sx-row">
      <Button small tone="line" onClick={refresh ? source.refresh : check} disabled={blocked}
        testId={`s31-check-${index}`} aria-label={`${label} for Vault ${item.vaultIndex}, limit ${item.address}`}>{label}</Button>
      {error && ["pair", "network", "unavailable", "stale"].includes(error.reason) &&
        <Link className="sx-link os-t-label" to="/settings">RPC settings</Link>}
    </div>
    <div role="status" aria-atomic="true" className="os-t-caption">
      {status === "checking" && "Checking this limit and both chain clocks…"}
      {status === "cancelled" && "Check cancelled."}
      {status === "expired" && "This check expired. Check again for a fresh reading."}
      {error && <ReadErrorText error={error} fallback={error.message} />}
      {result && <Outcome item={item} result={result} />}
    </div>
  </div>;
}
