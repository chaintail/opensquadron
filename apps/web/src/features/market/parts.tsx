/**
 * Small parts shared by S16 and S17. The kit has no refresh glyph and no reading chip with the
 * provider names of this spec yet: they are built here until
 * D-03 ships them (change requests in README.md).
 */
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import type { Reading, UnixMs } from "@opensquadron/contracts";
import { Glyph } from "@opensquadron/ui-web";
import { chipText, isOld } from "./model.ts";

/** Prices carry their age; a clock that ticks once a second keeps "4 s" honest. */
export function useNow(everyMs = 1000): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return Math.max(now, Date.now());
}

/** The reading chip: provider and age, and after its freshness limit "old" in the review colour. */
export function ReadingChip({ reading, now, testId }: { reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">; now: UnixMs; testId?: string }): ReactElement {
  const old = isOld(reading, now);
  return (
    <span className={old ? "os-src os-src--old" : "os-src"} data-testid={testId} data-old={old ? "true" : undefined}>
      {old ? <Glyph name="bang" /> : null}
      {chipText(reading, now)}
    </span>
  );
}

/** ↻, drawn on the kit's 24 unit grid and stroked like the kit's outline glyphs. */
export function RefreshGlyph(): ReactElement {
  return (
    <svg className="os-glyph s16-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19.8 4.6v4.2h-4.2" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
