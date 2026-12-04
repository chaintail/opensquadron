/**
 * Table, sparkline, bars and the section heads, lifted from Onyx (`.tbl`, `.navchart`, `.bar`,
 * `.gauge`, `.sh`, `.sec>h3`). Figures are end-aligned and tabular. The allocation bar is Onyx's
 * 8 px bar split in the accent and `line.strong` (an extension, ONYX-DELTA (e)); a legend names
 * every part, so colour is never the only signal.
 */
import { createElement as h, useLayoutEffect, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { Exact } from "@opensquadron/contracts";
import { clampPercent, compareExact, shareOf, sumExact } from "../format/number.ts";
import { sparkGeometry } from "../logic.ts";

// ---- table ----

export interface Column<Row> {
  key: string;
  head: string;
  /** Figures end-aligned. */
  align?: "start" | "end";
  /** Keys, signatures, slots. */
  mono?: boolean;
  cell: (row: Row) => ReactNode;
  /** Second line under the cell, in mono small. */
  sub?: (row: Row) => ReactNode;
  /** Test id of the cell: `s19-row-<account>-owner`. */
  testId?: (row: Row) => string | undefined;
}

export interface TableProps<Row> {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  /** The planner's pick, marked in the machine colour. */
  best?: (row: Row) => boolean;
  caption?: string;
  testId?: string;
  /** Test id of each body row: `s19-row-<account>`. */
  rowTestId?: (row: Row) => string | undefined;
}

/** A table that scrolls sideways inside its own box when a phone is too narrow. */
export function Table<Row>({ columns, rows, rowKey, best, caption, testId, rowTestId }: TableProps<Row>): ReactElement {
  const cls = (c: Column<Row>) => [c.align === "end" && "os-end", c.mono && "os-mono"].filter(Boolean).join(" ") || undefined;
  return h(
    "div",
    { className: "os-table-wrap", "data-testid": testId, tabIndex: 0, role: "region", "aria-label": caption },
    h(
      "table",
      { className: "os-table" },
      caption ? h("caption", { className: "os-sr" }, caption) : null,
      h("thead", null, h("tr", null, ...columns.map((c) => h("th", { key: c.key, scope: "col", className: c.align === "end" ? "os-end" : undefined }, c.head)))),
      h(
        "tbody",
        null,
        ...rows.map((r) =>
          h(
            "tr",
            { key: rowKey(r), className: best?.(r) ? "is-best" : undefined, "data-testid": rowTestId?.(r) },
            ...columns.map((c) => h("td", { key: c.key, className: cls(c), "data-testid": c.testId?.(r) }, c.cell(r), c.sub ? h("small", null, c.sub(r)) : null)),
          ),
        ),
      ),
    ),
  );
}

// ---- sparkline ----

export interface SparklineProps {
  values: Exact[];
  /** What the line shows, read by screen readers: "Treasury value over 30 days, from $1.2M to $1.3M". */
  label: string;
  height?: number;
  /** The `color.chart.area` fill under the line. */
  area?: boolean;
  /** Dashed rules at a quarter, half and three quarters. */
  grid?: boolean;
  tone?: "ink" | "pass" | "stop";
  /** Captions under the line, start and end: "30 d" and "now". */
  axis?: [string, string];
  /** Width before the first measure. */
  initialWidth?: number;
  testId?: string;
}

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
let hatchSeq = 0;

/** Drawn to its measured width so the hatch and the end dot keep their shape. */
export function Sparkline({ values, label, height = 48, area, grid, tone = "ink", axis, initialWidth = 320, testId }: SparklineProps): ReactElement {
  const box = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(initialWidth);
  const [hatch] = useState(() => `os-hatch-${++hatchSeq}`);
  useIsoLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const cw = Math.round(el.clientWidth);
      if (cw > 0) setW(cw);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const g = sparkGeometry(values, w, height, 5);
  return h(
    "div",
    { className: tone === "ink" ? "os-spark" : `os-spark os-spark--${tone}`, "data-testid": testId },
    h(
      "div",
      { ref: box },
      h(
        "svg",
        { viewBox: `0 0 ${w} ${height}`, height, role: "img", "aria-label": label, "data-hatch": hatch },
        grid ? [0.25, 0.5, 0.75].map((f) => h("line", { key: f, className: "os-spark__grid", x1: 0, x2: w, y1: height * f, y2: height * f })) : null,
        g && area ? h("path", { className: "os-spark__area", d: g.area }) : null,
        g ? h("path", { className: "os-spark__ln", d: g.line }) : null,
        g ? h("circle", { className: "os-spark__end", cx: g.end.x, cy: g.end.y, r: 3 }) : null,
        g ? null : h("line", { className: "os-spark__grid", x1: 0, x2: w, y1: height / 2, y2: height / 2 }),
      ),
    ),
    axis ? h("div", { className: "os-spark__axis", "aria-hidden": true }, h("span", null, axis[0]), h("span", null, axis[1])) : null,
  );
}

// ---- bars ----

export type Pattern = "solid" | "hatch" | "cross" | "dots" | "lines" | "open";
export const PATTERNS: Pattern[] = ["solid", "hatch", "cross", "dots", "lines", "open"];

export interface Segment {
  key: string;
  label: string;
  /** Exact value; widths are its share of the sum. */
  value: Exact;
  /** Shown in the legend: "42.1%". */
  share?: string;
  pattern?: Pattern;
}

/** Allocation across assets or vaults: one 8 px bar, 3 px gaps, a legend with names and shares. */
export function AllocationBar({ segments, label, legend = true, testId }: { segments: Segment[]; label: string; legend?: boolean; testId?: string }): ReactElement {
  const total = sumExact(segments.map((s) => s.value));
  const tone = (i: number) => `os-alloc__s os-alloc__s--${i % 4}`;
  return h(
    "div",
    { "data-testid": testId },
    h(
      "div",
      { className: "os-alloc", role: "img", "aria-label": label },
      ...segments.map((s, i) => h("i", { key: s.key, className: tone(i), style: { flex: `${shareOf(s.value, total)} 1 0` } })),
    ),
    legend
      ? h(
          "ul",
          { className: "os-legend" },
          ...segments.map((s, i) =>
            h(
              "li",
              { key: s.key },
              h("i", { className: tone(i), "aria-hidden": true }),
              h("b", { className: "os-legend__name" }, s.label),
              s.share ? h("span", { className: "os-legend__pct" }, s.share) : null,
            ),
          ),
        )
      : null,
  );
}

export interface MeterRow {
  key: string;
  label: string;
  /** Fill in percent of the track, "0" to "100". */
  fill: Exact;
  /** Optional target marker in percent: a 2 px ink cap. */
  mark?: Exact;
  /** "6.0 SOL", "42%". */
  value: string;
  pattern?: Pattern;
}

/** Labelled bars on one scale: exposure by venue, coverage against a target. */
export function MeterRows({ rows, testId }: { rows: MeterRow[]; testId?: string }): ReactElement {
  return h(
    "ul",
    { className: "os-meters", "data-testid": testId },
    ...rows.map((r) =>
      h(
        "li",
        { key: r.key, className: "os-meter" },
        h("span", null, r.label),
        h(
          "span",
          { className: "os-meter__track", "aria-hidden": true },
          h("i", { className: "os-meter__fill", style: { width: `${clampPercent(r.fill)}%` } }),
          r.mark ? h("i", { className: "os-meter__mark", style: { left: `${clampPercent(r.mark)}%` } }) : null,
        ),
        h("b", { className: "os-meter__val" }, r.value),
      ),
    ),
  );
}

/**
 * A thin gauge: health, margin used, or a before and after pair. With `before`, the change between
 * the two is hatched (in the pass colour when it grew).
 */
export function Gauge({ value, before, tone = "ink", text, label, testId }: { value: Exact; before?: Exact; tone?: "ink" | "pass" | "review" | "stop"; text?: string; label: string; testId?: string }): ReactElement {
  const now = clampPercent(value);
  const parts: ReactElement[] = [];
  if (before === undefined) {
    parts.push(h("i", { key: "n", className: "os-gauge__now", style: { width: `${now}%` } }));
  } else {
    const b = clampPercent(before);
    const grew = compareExact(now, b) >= 0;
    const lo = grew ? b : now;
    const hi = grew ? now : b;
    parts.push(h("i", { key: "n", className: "os-gauge__now", style: { width: `${lo}%` } }));
    parts.push(h("i", { key: "d", className: grew ? "os-gauge__diff is-up" : "os-gauge__diff", style: { left: `${lo}%`, width: `calc(${hi}% - ${lo}%)` } }));
  }
  return h(
    "span",
    { className: tone === "ink" ? "os-gauge" : `os-gauge os-gauge--${tone}`, "data-testid": testId, role: "img", "aria-label": label },
    h("span", { className: "os-gauge__track" }, ...parts),
    text ? h("span", { className: "os-gauge__val", "aria-hidden": true }, text) : null,
  );
}

// ---- section heads ----

/**
 * Two heads. `detail` (the default): Onyx's detail section head (`.sec>h3`), a 12 px 700 eyebrow in
 * `text.secondary` with the action beside it. `list`: Onyx's list section head (`.sh`), an 18 px
 * 600 heading with an optional count pill (`countTone: "you"` on the accent) and a link on the
 * right. `no` is kept for callers and no longer drawn.
 */
export function SectionHead({ title, no: _no, action, level = 2, id, variant = "detail", count, countTone, testId }: { title: string; no?: string; action?: ReactNode; level?: 2 | 3; id?: string; variant?: "detail" | "list"; count?: number; countTone?: "you"; testId?: string }): ReactElement {
  const tag = level === 2 ? "h2" : "h3";
  if (variant === "list") {
    return h(
      "div",
      { className: "os-sh", "data-testid": testId },
      h(tag, { className: "os-sh__title", id }, title, count === undefined ? null : h("span", { className: countTone === "you" ? "os-sh__cnt is-you" : "os-sh__cnt" }, String(count))),
      action ? h("span", { className: "os-sh__act" }, action) : null,
    );
  }
  return h("div", { className: "os-sec", "data-testid": testId }, h(tag, { className: "os-t-placard", id }, title), action ? h("span", { className: "os-sec__act" }, action) : null);
}
