import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button } from "@opensquadron/ui-web";
import { sameConnection } from "../../app/cluster.ts";
import { Link, useIdentity, useLocation, useSettings } from "../../app/index.ts";
import { loadSettings } from "../../app/SettingsProvider.tsx";
import { onWalletChange, walletCurrent } from "../connect/walletCurrent.ts";
import { CHANGED_RECEIPT } from "../hedge/engine/receipt.ts";
import { proposalNumber } from "../sign/recovery.ts";
import type { CheckResult } from "../sign/reconcile.ts";
import { discover, help, isExecution, titleOf, type SavedAction, type Scope } from "./recoveries.ts";

function useSaved(scope: Scope, hints: readonly string[], explicit: string) {
  const source = useMemo(() => {
    const indexes = explicit ? [explicit, ...hints] : hints;
    const watched = new Set<string>();
    const read = () => {
      watched.clear();
      return discover(scope, indexes, watched);
    };
    let snapshot = read();
    const listeners = new Set<() => void>();
    const refresh = () => {
      snapshot = read();
      listeners.forEach(listener => listener());
    };
    return {
      refresh,
      snapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        const changed = (event: StorageEvent) => {
          if (event.key === null || watched.has(event.key)) refresh();
        };
        window.addEventListener("storage", changed);
        window.addEventListener(CHANGED_RECEIPT, refresh);
        window.addEventListener("focus", refresh);
        window.addEventListener("pageshow", refresh);
        document.addEventListener("visibilitychange", refresh);
        refresh();
        return () => {
          listeners.delete(listener);
          window.removeEventListener("storage", changed);
          window.removeEventListener(CHANGED_RECEIPT, refresh);
          window.removeEventListener("focus", refresh);
          window.removeEventListener("pageshow", refresh);
          document.removeEventListener("visibilitychange", refresh);
        };
      },
    };
  }, [scope, hints, explicit]);
  return { ...useSyncExternalStore(source.subscribe, source.snapshot), refresh: source.refresh };
}

const results = {
  pending: "The providers haven’t confirmed the same result. Check again before taking action.",
  changed: "The saved action changed or was cleared. Check the latest record before trying again.",
  busy: "Finish any other open requests and check again. Make sure this browser allows site storage.",
  network: "Couldn’t verify the network with both providers. Check the connection and Settings.",
  storage: "Couldn’t update the saved receipt. Check wallet activity before trying again.",
  unavailable: "Couldn’t load the status check. Reconnect and try again.",
};

type Outcome = CheckResult | "unavailable";
interface Notice { result: Outcome; item: SavedAction }

function Result({ notice, multisig }: { notice: Notice; multisig: string }) {
  const { result, item } = notice;
  if (result !== "confirmed" && result !== "failed" && result !== "expired") return <>{results[result]}</>;
  const index = item.receipt.index;
  const proposal = index !== "0";
  const created = proposal && item.kind !== "sign";
  return <>
    {titleOf(item)}{proposal && <> · <bdi>#{index}</bdi></>}.{" "}
    {result === "failed" ? "The transaction failed." : result === "expired" ?
      "The transaction expired without confirmation." : created ?
        "Proposal creation confirmed. Approval and execution are separate." : "Transaction confirmed."}
    {result === "confirmed" && proposal && <Link className="resume-next" to={`/s/${multisig}/proposals/${index}`}>Review proposal</Link>}
  </>;
}

interface Props {
  scope: Scope;
  hints: readonly string[];
  linked: boolean;
  activity?: boolean;
  children: ReactNode;
}

const PAGE = 5;

export function SavedChecks({ scope, hints, linked, activity, children }: Props) {
  const [limit, setLimit] = useState(PAGE);
  const [number, setNumber] = useState("");
  const [lookup, setLookup] = useState<string | null>(null);
  const explicit = lookup && proposalNumber(lookup) ? lookup : "";
  const { rows, issues, refresh } = useSaved(scope, hints, explicit);
  const found = rows.find(row => isExecution(row) && row.receipt.index === explicit);
  const ordered = found ? [found, ...rows.filter(row => row !== found)] : rows;
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const adapter = useWallet().wallet?.adapter;
  const location = useLocation();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<SavedAction | null>(null);
  const running = useRef<AbortController | null>(null);
  const message = useRef<HTMLDivElement>(null);
  const refreshNow = useRef(refresh);
  useLayoutEffect(() => { refreshNow.current = refresh; }, [refresh]);

  useLayoutEffect(() => {
    const cancel = () => {
      running.current?.abort();
      running.current = null;
      setBusy(null);
      setNotice(null);
    };
    cancel();
    const stop = onWalletChange(adapter, scope.creator ?? undefined, cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      stop();
      window.removeEventListener("pagehide", cancel);
      running.current?.abort();
      running.current = null;
    };
  }, [adapter, identity, scope, settings, location]);

  async function check(item: SavedAction) {
    if (running.current || !pair.ok) return;
    const request = new AbortController();
    running.current = request;
    const current = () => running.current === request && !request.signal.aborted &&
      window.location.pathname === location.pathname && window.location.search === location.search &&
      window.location.hash === location.hash && sameConnection(settings, loadSettings()) &&
      (!scope.creator || walletCurrent(adapter, scope.creator));
    setBusy(item);
    setNotice(null);
    let result: Outcome = "unavailable";
    try {
      const { checkSaved } = await import("./checkSaved.ts");
      if (current()) result = await checkSaved(scope, item, { settings, signal: request.signal, current });
    } catch { /* Never show provider errors or continue to a signing route. */ }
    finally {
      if (running.current === request) {
        const display = current();
        running.current = null;
        setBusy(null);
        refreshNow.current();
        if (display) {
          if (result === "confirmed" || result === "failed" || result === "expired") setLookup(null);
          setNotice({ result, item });
          requestAnimationFrame(() => message.current?.focus());
        }
      }
    }
  }

  const visible = linked || rows.length > 0 || !!notice || !!busy;
  const finder = !!scope.creator && (activity || rows.some(row => row.kind === "sign") || lookup !== null);
  return (
    <>
      {visible && (
        <div className="resume-local" role="group" aria-label="Saved on this device" data-testid="resume-local">
          {children}
          {rows.length > 0 && (
            <div className="resume-guidance os-t-caption">
              {pair.ok ? "Status unknown. Check without signing or sending again." :
                <>Choose two independent providers in <Link className="resume-next" to="/settings">Settings</Link> to check status.</>}
            </div>
          )}
          {ordered.slice(0, limit).map(item => {
            const index = item.receipt.index;
            const title = titleOf(item);
            const checking = busy?.receipt.signature === item.receipt.signature;
            return (
              <div className="resume-check" key={item.receipt.signature} data-testid={`resume-${item.kind}`}>
                <span className="resume-label">
                  <span className="os-t-label">{title}{index !== "0" && <> · <bdi>#{index}</bdi></>}</span>
                  <span className="os-t-caption">
                    {item.kind === "trade" ? "Shared on this device" : "This wallet"}
                    {item.kind !== "sign" && index !== "0" ? " · Proposal creation" : ""}
                  </span>
                </span>
                <Button tone="line" disabled={!pair.ok || !!busy} loading={checking}
                  aria-label={`Check status of ${title}${index === "0" ? "" : " #" + index}`}
                  onClick={() => void check(item)}>{checking ? "Checking…" : "Check status"}</Button>
              </div>
            );
          })}
          {ordered.length > limit && <Button wide tone="quiet" onClick={() => setLimit(n => n + PAGE)}>
            Show {Math.min(PAGE, ordered.length - limit)} more saved actions
          </Button>}
          <div role="status" aria-atomic="true" className="resume-result os-t-body" ref={message} tabIndex={-1} data-testid="resume-result">
            {notice && <Result notice={notice} multisig={scope.multisig} />}
          </div>
        </div>
      )}
      {issues.length > 0 && <div role="status" className="resume-help os-t-caption" data-testid="resume-help">
        {issues.map(issue => <div key={issue}>{help[issue]}</div>)}
      </div>}
      {finder && <details className="resume-lookup os-t-caption">
        <summary>Find a saved execution</summary>
        <p>Only recent proposals are checked automatically on this device. Enter a proposal number to look for another saved execution by this wallet.</p>
        <form onSubmit={event => { event.preventDefault(); refresh(); setLookup(number.trim()); }}>
          <label>Proposal number
            <input type="text" inputMode="numeric" autoComplete="off" value={number} onChange={event => {
              setNumber(event.currentTarget.value);
              setLookup(null);
            }} />
          </label>
          <Button type="submit" tone="line" disabled={!!busy}>Find on device</Button>
        </form>
        <div role="status">{lookup !== null && (!explicit ? "Enter a positive proposal number without leading zeros." : found ?
          "Found a saved execution. Check its status above." : issues.length ? "Couldn’t verify a matching receipt." :
            "No matching execution saved for this wallet here. Check wallet activity for the outcome.")}</div>
      </details>}
    </>
  );
}
