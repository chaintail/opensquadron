import { useLayoutEffect, useRef, useState } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { Button } from "@opensquadron/ui-web";
import { InterruptedReads, type ReadNotice } from "./interruptedReads.ts";
import { Link } from "./router.tsx";

function appearsOffline() {
  return !onlineManager.isOnline() || !navigator.onLine;
}

export function useReadContinuity() {
  const client = useQueryClient();
  const [reads] = useState(() => new InterruptedReads());
  const [notice, setNotice] = useState<ReadNotice>({ mode: null, countPaused: false });

  useLayoutEffect(() => {
    const cache = client.getQueryCache();
    let queued = false, active = true;
    function check() {
      if (!active) return;
      const next = reads.notice(cache.getAll(), appearsOffline());
      setNotice(prev => prev.mode === next.mode && prev.countPaused === next.countPaused ? prev : next);
    }
    const stop = cache.subscribe(event => {
      if (event.type === "observerResultsUpdated" || event.type === "observerOptionsUpdated") return;
      reads.update(event, appearsOffline());
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        check();
      });
    });
    const disconnect = onlineManager.subscribe(check);
    // Cover an initially offline browser before the first change event.
    window.addEventListener("online", check);
    check();
    return () => {
      active = false;
      stop();
      disconnect();
      window.removeEventListener("online", check);
    };
  }, [client, reads]);

  function refresh() {
    if (appearsOffline()) return;
    void client.refetchQueries({ type: "active", predicate: q => reads.canRefresh(q) }, { cancelRefetch: false });
  }
  return { ...notice, refresh };
}

/** An import failure needs a new document. Never reload, navigate or retry a submission on our own. */
export function ReloadPage({ title }: { title: string }) {
  return <div className="os-empty" role="alert">
    <p className="os-empty__title">{title}</p>
    <p className="os-empty__text">Check your connection before reloading this address. You may lose unsaved changes and tab-only settings. Check any pending transaction before trying again.</p>
    <div className="os-empty__act flex flex-wrap justify-center gap-2">
      <button type="button" onClick={() => window.location.reload()} className="os-btn os-btn--secondary">Reload</button>
      <Link to="/more" className="os-btn os-btn--secondary">Open menu</Link>
    </div>
  </div>;
}

const words = {
  offline: "Your browser appears offline. Reconnect to check the data on this page.",
  saved: "Your browser appears offline. Previously loaded data may be out of date.",
  checking: "Checking for updates. Previously loaded data may be out of date.",
  refresh: "Some data hasn’t been checked since the connection was interrupted.",
};

export function ReadContinuity({ mode, refresh }: Pick<ReturnType<typeof useReadContinuity>, "mode" | "refresh">) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    return () => {
      if (node?.contains(document.activeElement)) node.closest("main")?.focus({ preventScroll: true });
    };
  }, [mode]);
  if (!mode) return null;
  if (mode === "reload") return <ReloadPage title="Couldn’t load the account reader" />;
  return <div className="os-queue-status os-t-body-small" data-testid="read-continuity" ref={box}>
    <div role="status" aria-atomic="true">{words[mode]}</div>
    {mode === "refresh" && <Button small onClick={event => {
      // A fast local read can remove the button before layout effects clean up.
      event.currentTarget.closest("main")?.focus({ preventScroll: true });
      refresh();
    }}>Refresh data</Button>}
  </div>;
}
