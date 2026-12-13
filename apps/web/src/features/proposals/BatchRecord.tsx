import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProposalView } from "@opensquadron/contracts";
import { Button } from "@opensquadron/ui-web";
import { sameConnection, verifySigningNetwork } from "../../app/cluster.ts";
import { loadSettings, useSettings } from "../../app/SettingsProvider.tsx";
import type { BatchReview } from "../../data/api/index.ts";
import { votePair } from "./nested.ts";
import type { BatchRecord } from "./recordText.ts";

const RECENT = 15_000;

function download(record: BatchRecord) {
  const href = URL.createObjectURL(new Blob([record.text], { type: "text/plain;charset=utf-8" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = record.filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(href);
  }
}

type View = {
  scope: object;
  preview?: { page: BatchReview; record: BatchRecord };
  busy?: boolean;
  issue?: string;
};

/** Keep the operation alive through this group's own refetch only. The surrounding
 * WindowRead remounts on every page change, parent refresh or proposal replacement. */
export function useBatchRecord(proposal: ProposalView, page: BatchReview | undefined, recheck: () => Promise<BatchReview | undefined>) {
  const { settings, pair } = useSettings();
  const scope = useMemo(() => ({ proposal, settings }), [proposal, settings]);
  const active = useRef<AbortController | null>(null);
  const [view, setView] = useState<View>();
  const state = view?.scope === scope ? view : undefined;
  const preview = page && state?.preview?.page === page ? state.preview.record : undefined;
  const target = useRef<HTMLParagraphElement>(null);
  const focus = useRef(false);
  const [earlier, setEarlier] = useState(false);

  useLayoutEffect(() => {
    const cancel = () => {
      active.current?.abort();
      active.current = null;
      focus.current = false;
      setView(undefined);
    };
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", cancel);
    window.addEventListener("popstate", cancel);
    return () => {
      active.current?.abort();
      active.current = null;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("popstate", cancel);
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (focus.current && target.current) {
      target.current.focus();
      focus.current = false;
    }
  });
  useEffect(() => {
    if (!preview) return;
    const remaining = preview.checkedAt + RECENT - Date.now();
    setEarlier(remaining <= 0);
    const timer = setTimeout(() => setEarlier(true), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [preview]);

  async function check(save: boolean) {
    if (!page?.items.length || active.current || (save && !preview)) return;
    const operation = new AbortController();
    active.current = operation;
    const start = Date.now();
    const tick = performance.now();
    const location = window.location.href;
    const valid = () => {
      const age = Date.now() - start;
      return !operation.signal.aborted && !document.hidden && window.location.href === location &&
        sameConnection(settings, loadSettings()) && age >= 0 && age < RECENT && performance.now() - tick < RECENT;
    };
    setView({ scope, busy: true });
    let issue = "Couldn’t verify this network with both providers. Check Settings and try again.";
    try {
      if (!valid() || !votePair(pair, proposal.read) || !votePair(pair, page.read)) throw new Error();
      await verifySigningNetwork(settings, (url, init) => fetch(url, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, operation.signal]) : operation.signal,
      }));
      issue = "The check expired or the group changed. Review the current items and prepare a new record.";
      if (!valid()) throw new Error();
      const [{ sameWindow, recordText }, fresh] = await Promise.all([import("./recordText.ts"), recheck()]);
      if (!valid() || !fresh || !sameWindow(page, fresh)) throw new Error();
      // Preserve the exact text the reader inspected. A long reading time is fine.
      // Each download starts a new network and account check with its own deadline.
      const record = preview ?? recordText(proposal, fresh, settings.network, Date.now());
      if (!valid()) throw new Error();
      if (save) {
        issue = "Couldn’t download this record. Prepare it again or check your browser settings.";
        download(record);
      }
      focus.current = true;
      setView({ scope, preview: { page: fresh, record } });
    } catch {
      if (operation.signal.aborted) return;
      focus.current = true;
      setView({ scope, issue });
    } finally {
      if (active.current === operation) active.current = null;
    }
  }

  if (!page?.items.length) return null;
  const last = page.first + page.items.length - 1;
  const label = last === page.first ? "item " + last : "items " + page.first + "–" + last;
  return <div className="pd-record" data-testid="s10-batch-record">
    {state?.issue && <p role="alert" className="os-t-body-small" tabIndex={-1} ref={target}>{state.issue}</p>}
    {state?.busy ? <p role="status" className="os-t-body-small">Checking the network and these items…</p>
      : preview ? <>
        <p className="os-t-label" tabIndex={-1} ref={target}>Local record · {label} of {page.size}</p>
        <p className="os-t-body-small">
          {earlier && "This is an earlier observation. "}Download rechecks these items first. The file includes account addresses.
        </p>
        <pre tabIndex={0} className="os-t-mono-small" aria-label="Local batch record" data-testid="s10-batch-text">{preview.text}</pre>
        <div className="pd-record-actions">
          <Button small tone="secondary" testId="s10-batch-download" onClick={() => void check(true)}>Download text file</Button>
          <Button small onClick={() => {
            setView(undefined);
            requestAnimationFrame(() => document.getElementById("pd-prepare-record")?.focus());
          }}>Close record</Button>
        </div>
      </> : <Button small tone="secondary" testId="s10-batch-prepare" id="pd-prepare-record" onClick={() => void check(false)}>
        Prepare record for {label}
      </Button>}
  </div>;
}
