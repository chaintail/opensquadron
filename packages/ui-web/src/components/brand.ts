/**
 * The picked pieces, drawn from the token file and never redrawn:
 *
 * - `Mark`: Topaz's four darts (`mark.darts`), in ink.
 * - `WordMark`: Topaz's lettering, outlined (`wordmark.open`, `wordmark.squadron`), so it renders
 *   without the font; sized in em of `type.wordmark` (or `type.wordmarkSplash`).
 * - `Loader`: the splash flight, small and repeating (profile section 9): the four darts rise in on
 *   a 1240 ms cycle, phase-locked to one clock so every loader on screen flies in step.
 * - `Arrows`: Onyx's approval formation (`ring()` in the entry), for the quorum and the seal.
 * - `Chevrons`: Garnet's member count, one chevron per member, the threshold filled.
 * - `MemberVic`: Garnet's vic at the top of the squadron page.
 */
import { createElement as h, useState, type ReactElement, type ReactNode } from "react";
import { tokens } from "@opensquadron/ui-tokens";

const DARTS = Object.values(tokens.mark.darts) as string[];

export function Mark({ className, testId }: { className?: string; testId?: string }): ReactElement {
  return h(
    "svg",
    { className: className ? `os-mark ${className}` : "os-mark", viewBox: tokens.mark.viewBox, "aria-hidden": true, focusable: "false", "data-testid": testId },
    h("g", { fill: "currentColor" }, ...DARTS.map((d) => h("path", { key: d, d }))),
  );
}

const WM = tokens.wordmark.viewBox.split(/\s+/).map(Number) as [number, number, number, number];
/** The outlined word mark is drawn at 1000 units to the em. */
const WM_EM = { width: WM[2] / 1000, height: WM[3] / 1000 };

/** "OPEN" light, "SQUADRON" heavy, outlined; `label` names it for assistive technology. */
export function WordMark({ splash, label, className }: { splash?: boolean; label?: string; className?: string }): ReactElement {
  const cls = ["os-wordmark", splash && "os-wordmark--splash", className].filter(Boolean).join(" ");
  return h(
    "svg",
    {
      className: cls,
      viewBox: tokens.wordmark.viewBox,
      style: { width: `${WM_EM.width}em`, height: `${WM_EM.height}em` },
      role: label ? "img" : undefined,
      "aria-label": label,
      "aria-hidden": label ? undefined : true,
      focusable: "false",
    },
    h("g", { fill: "currentColor" }, h("path", { d: tokens.wordmark.open }), h("path", { d: tokens.wordmark.squadron })),
  );
}

/** One loader cycle: two dart flights (1240 ms). */
export const LOADER_CYCLE_MS = tokens.splash.dartFlyMs * 2;

/** The negative delay that puts a loader created at `now` on the shared clock. */
export function loaderEpoch(now: number, cycle = LOADER_CYCLE_MS): number {
  const into = ((now % cycle) + cycle) % cycle;
  return into === 0 ? 0 : -into;
}

/** Topaz's darts flying in, repeating; still under reduced motion. `label` makes it a status. */
export function Loader({ label, className, testId }: { label?: string; className?: string; testId?: string }): ReactElement {
  const [epoch] = useState(() => loaderEpoch(Date.now()));
  return h(
    "svg",
    {
      className: className ? `os-loader ${className}` : "os-loader",
      viewBox: tokens.mark.viewBox,
      style: { ["--os-epoch" as string]: `${epoch}ms` },
      role: label ? "status" : undefined,
      "aria-label": label,
      "aria-hidden": label ? undefined : true,
      focusable: "false",
      "data-testid": testId,
    },
    h("g", { fill: "currentColor" }, ...DARTS.map((d, i) => h("path", { key: d, d, style: { ["--os-k" as string]: i } }))),
  );
}

// ---- Onyx's approval formation ----

const ARROW = "M0 -6L5.5 6L0 3L-5.5 6Z";

/** Positions of `n` arrowheads in Onyx's formation: a lead and wings, or pairs. */
export function arrowPositions(n: number): [number, number][] {
  const p: [number, number][] = [];
  if (n % 2 === 1) {
    p.push([0, 0]);
    for (let i = 1; i < n; i++) {
      const row = Math.ceil(i / 2);
      p.push([(i % 2 ? -1 : 1) * row, row]);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / 2);
      p.push([(i % 2 ? 1 : -1) * (row + 0.5), row]);
    }
  }
  return p;
}

export type ArrowState = "on" | "off" | "ink" | "dim";

/** Onyx's formation in a 32-unit box drawn at `size` px: accent when given, outlined when open. */
export function Arrows({ n, size = 24, states = [] }: { n: number; size?: number; states?: ArrowState[] }): ReactElement {
  const pos = arrowPositions(Math.max(1, n));
  const DX = 11.8;
  const DY = 10.4;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const [px, py] of pos) {
    x0 = Math.min(x0, px * DX - 5.5);
    x1 = Math.max(x1, px * DX + 5.5);
    y0 = Math.min(y0, py * DY - 6);
    y1 = Math.max(y1, py * DY + 6);
  }
  const sc = Math.min(27 / (x1 - x0), 27 / (y1 - y0), 1.12);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return h(
    "svg",
    { className: "os-arrows", width: size, height: size, viewBox: "0 0 32 32", "aria-hidden": true, focusable: "false" },
    ...pos.map(([px, py], i) =>
      h("path", {
        key: i,
        className: `os-arrows--${states[i] ?? "off"}`,
        transform: `translate(${(16 + (px * DX - cx) * sc).toFixed(2)} ${(16 + (py * DY - cy) * sc).toFixed(2)}) scale(${sc.toFixed(3)})`,
        d: ARROW,
      }),
    ),
  );
}

// ---- Garnet's member count ----

/**
 * One chevron per member: the first `approve` filled in ink, the rest outlined in `text.muted`;
 * your own chevron (1-based `you`), when outside the threshold, outlined in the accent.
 */
export function Chevrons({ members, approve, you, testId }: { members: number; approve: number; you?: number; testId?: string }): ReactElement {
  const n = Math.max(0, members);
  const cells: ReactElement[] = [];
  for (let i = 1; i <= n; i++) {
    const cls = i <= approve ? "on" : i === you ? "you" : "off";
    cells.push(h("svg", { key: i, className: `os-chev os-chev--${cls}`, viewBox: tokens.formation.viewBox, "aria-hidden": true, focusable: "false" }, h("path", { d: tokens.formation.chevron })));
  }
  return h("span", { className: "os-chevs", role: "img", "aria-label": `${approve} of ${n} approve`, "data-testid": testId }, ...cells);
}

export interface VicMember {
  key: string;
  /** "Desk wallet", "You". */
  label: string;
  you?: boolean;
}

/**
 * Garnet's vic: the lead at the top centre, wings at 15% and 85% one row lower. A squadron of two
 * puts the lead at 32% and the wing at 68%; more than three continue the wings outwards and
 * downwards at the same steps (profile section 11).
 */
export function vicPlaces(n: number): { left: string; row: number }[] {
  if (n <= 0) return [];
  if (n === 1) return [{ left: "50%", row: 0 }];
  if (n === 2) return [{ left: "32%", row: 0 }, { left: "68%", row: 1 }];
  const inset = parseFloat(String(tokens.formation.vicSideInset));
  const step = 50 - inset;
  const out: { left: string; row: number }[] = [{ left: "50%", row: 0 }];
  for (let i = 1; i < n; i++) {
    const row = Math.ceil(i / 2);
    const side = i % 2 ? -1 : 1;
    out.push({ left: `${50 + side * step * row}%`, row });
  }
  return out;
}

export function MemberVic({ members, approve, caption, label, testId }: { members: VicMember[]; approve: number; caption?: ReactNode; label?: string; testId?: string }): ReactElement {
  const places = vicPlaces(members.length);
  const rows = Math.max(0, ...places.map((p) => p.row));
  return h(
    "div",
    { className: "os-vichero", "data-testid": testId },
    h(
      "div",
      { className: "os-vic", role: "img", "aria-label": label ?? `${members.length} members, ${approve} approve`, style: { ["--os-rows" as string]: rows } },
      ...members.map((m, i) =>
        h(
          "div",
          { key: m.key, className: m.you ? "os-vic__p is-you" : "os-vic__p", style: { left: places[i]!.left, ["--os-row" as string]: places[i]!.row } },
          h("svg", { viewBox: tokens.formation.viewBox, "aria-hidden": true, focusable: "false" }, h("path", { d: tokens.formation.chevron })),
          h("span", null, m.label),
        ),
      ),
    ),
    h("div", { className: "os-vichero__count" }, `${approve} of ${members.length}`, h("small", null, "to approve")),
    caption ? h("div", { className: "os-vichero__cap" }, caption) : null,
  );
}
