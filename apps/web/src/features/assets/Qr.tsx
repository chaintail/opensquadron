import { useMemo } from "react";
import { qrMatrix } from "./qr.ts";
import { qrMatrix as requestMatrix } from "../connect/bridge/qr.ts";

/** Quiet zone, in modules, on every side of the code. */
const QUIET = 4;

/**
 * The code for a text, drawn as one path so it stays sharp at any size. Dark modules take the
 * same dark ink and light quiet zone in both palettes.
 */
export function Qr({ text, label, testId, request = false }: { text: string; label: string; testId?: string; request?: boolean }) {
  const { size, path } = useMemo(() => {
    // A request containing a mint can exceed the address encoder’s 106-byte limit.
    const m = request ? requestMatrix(text) : qrMatrix(text);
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
  }, [text, request]);
  return (
    <svg className="s06-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges" data-testid={testId}>
      <rect width={size} height={size} className="s06-qr__bg" />
      <path d={path} className="s06-qr__ink" />
    </svg>
  );
}
