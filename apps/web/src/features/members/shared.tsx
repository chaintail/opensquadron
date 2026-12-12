/**
 * Shared navigation, refresh, and partial read states for treasury controls.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { rateLimit, ReadErrorText } from "../../app/index.ts";
import { routes } from "../../app/discover.ts";
import { FRESH_MS } from "../assets/model.ts";
import type { UnixMs } from "@opensquadron/contracts";
import { Button, Glyph } from "@opensquadron/ui-web";
import "./shared.css";

export function hasLimits(): boolean {
  return routes.some((r) => r.path === "/s/:multisig/limits");
}

export function oldRead(at: number, now: number): boolean {
  return at <= 0 || now - at > FRESH_MS.chain || at - now > FRESH_MS.chain;
}

export function Refresh({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return <button type="button" className="sx-link os-t-label" disabled={busy} onClick={onClick}>{busy ? "Refreshing…" : "Refresh"}</button>;
}

/**
 * Next to where it happened: what happened, and "Try again". With values already read it says which
 * time they are from, so a stale page is never mistaken for a fresh one.
 */
export function ErrorRow({ message, showingFrom, onRetry, testId, error, retrying = false }: { message: string; showingFrom?: string | null; onRetry: () => void; testId: string; error?: unknown; retrying?: boolean }): ReactNode {
  const now = useNow(1_000);
  const waitUntil = rateLimit(error)?.retryAt ?? 0;
  return (
    <div className="sx-error" role="alert" data-testid={testId}>
      <Glyph name="bang" className="sx-error__icon" />
      <div className="sx-error__text os-t-body">
        <b><ReadErrorText error={error} retrying={retrying} fallback={message} /></b>
        {showingFrom ? <span className="os-t-caption">{showingFrom}</span> : null}
      </div>
      <Button small onClick={onRetry} disabled={retrying || waitUntil > now} testId={`${testId}-retry`}>
        {retrying ? "Retrying…" : "Try again"}
      </Button>
    </div>
  );
}

/** The current time, ticking on a shared beat so every age changes together. */
export function useNow(stepMs: number): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      timer = setTimeout(tick, stepMs - (t % stepMs));
    };
    timer = setTimeout(tick, stepMs - (Date.now() % stepMs));
    return () => clearTimeout(timer);
  }, [stepMs]);
  return now;
}
