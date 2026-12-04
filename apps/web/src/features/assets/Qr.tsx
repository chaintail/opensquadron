import { useMemo } from "react";
import { qrMatrix } from "./qr.ts";

/** Quiet zone, in modules, on every side of the code. */
const QUIET = 4;

/**
 * The code for a text, drawn as one path so it stays sharp at any size. Dark modules take the
 * ink colour and the quiet zone the raised surface, so it scans in both palettes.
 */
export function Qr({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const { size, path } = useMemo(() => {
    const m = qrMatrix(text);
    const parts: string[] = [];
    m.forEach((row, r) => {
      let c = 0;
      while (c < row.length) {
        if (!row[c]) {
          c++;
          continue;
        }
        let end = c;
        while (end < row.length && row[end]) end++;
        parts.push(`M${c + QUIET} ${r + QUIET}h${end - c}v1h${c - end}z`);
        c = end;
      }
    });
    return { size: m.length + QUIET * 2, path: parts.join("") };
  }, [text]);
  return (
    <svg className="s06-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges" data-testid={testId}>
      <rect width={size} height={size} className="s06-qr__bg" />
      <path d={path} className="s06-qr__ink" />
    </svg>
  );
}
