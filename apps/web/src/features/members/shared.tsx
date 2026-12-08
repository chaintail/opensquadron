/**
 * Parts S12 and S13 share: the page head, the error row and the stale line.
 * Both screens read the same snapshot and carry the same slot line.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ReadErrorText } from "../../app/index.ts";
import type { UnixMs } from "@opensquadron/contracts";
import { Button, Glyph } from "@opensquadron/ui-web";
import "./shared.css";

/** Title and the slot line. While loading the line keeps its place and its length. */
export function PageHead({ title, line, skeleton, testId }: { title: string; line?: string; skeleton?: boolean; testId?: string }) {
  return (
    <header className="sx-head">
      <h1 className="os-t-title sx-title">{title}</h1>
      {line ? (
        <p className={skeleton ? "os-t-caption sx-line sx-sk" : "os-t-caption sx-line"} data-testid={testId}>
          {line}
        </p>
      ) : null}
    </header>
  );
}

/**
 * Next to where it happened: what happened, and "Try again". With values already read it says which
 * time they are from, so a stale page is never mistaken for a fresh one.
 */
export function ErrorRow({ message, showingFrom, onRetry, testId, error, retrying = false }: { message: string; showingFrom?: string | null; onRetry: () => void; testId: string; error?: unknown; retrying?: boolean }): ReactNode {
  return (
    <div className="sx-error" role="alert" data-testid={testId}>
      <Glyph name="bang" className="sx-error__icon" />
      <div className="sx-error__text os-t-body">
        <b><ReadErrorText error={error} retrying={retrying} fallback={message} /></b>
        {showingFrom ? <span className="os-t-caption">{showingFrom}</span> : null}
      </div>
      <Button small onClick={onRetry} testId={`${testId}-retry`}>
        Try again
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
