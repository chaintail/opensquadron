/**
 * The action dock and the toast, lifted from S10's dock and S20's dock and toast on the reference
 * entry's `.dock` and `.toast`.
 *
 * Dock: on phones it sits on the bottom edge, bleeds through the page gutter, glass with a hairline
 * on top and the bottom inset below; from 900 px it is a card with the lift shadow, 16 px above the
 * bottom edge. Its row puts filled verbs at full width and secondary buttons at their own width.
 *
 * Toast: ink, one line, a glyph first, fixed above the tab bar on phones and near the bottom edge on
 * desktop. Opacity leads, the 8 px rise follows 40 ms later; it leaves by fading over `motion.exitMs`.
 */
import { createElement as h, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { tokens } from "@opensquadron/ui-tokens";
import { Glyph, type GlyphName } from "./glyph.ts";

export interface DockProps {
  children?: ReactNode;
  /** A text button on the leading edge that names what the dock acts on: "Short $599.20". */
  summary?: ReactNode;
  onSummary?: () => void;
  /** Distance from the bottom edge, for a tab bar that stays under the dock: "64px". */
  lift?: string;
  /** Drawn in place rather than stuck to the bottom edge: the kit page and still renders. */
  inline?: boolean;
  testId?: string;
  summaryTestId?: string;
}

export function Dock({ children, summary, onSummary, lift, inline, testId, summaryTestId }: DockProps): ReactElement {
  const style = lift ? { ["--os-dock-lift" as string]: lift } : undefined;
  return h(
    "div",
    { className: inline ? "os-dock os-dock--inline" : "os-dock", style, "data-testid": testId },
    summary === undefined
      ? children
      : h(
          "div",
          { className: "os-dock__row" },
          h("button", { type: "button", className: "os-dock__sum os-t-label", onClick: onSummary, "data-testid": summaryTestId }, summary),
          children,
        ),
  );
}

/** A row of dock buttons with `space.2` between them; filled verbs and holds take the free width. */
export function DockRow({ children }: { children?: ReactNode }): ReactElement {
  return h("div", { className: "os-dock__row" }, children);
}

export interface ToastProps {
  children?: ReactNode;
  glyph?: GlyphName | null;
  /** Fading out; set by `useToast` for the last `motion.exitMs` of its time. */
  leaving?: boolean;
  /** Drawn in place rather than fixed to the window: the kit page and still renders. */
  inline?: boolean;
  testId?: string;
}

export function Toast({ children, glyph = "check", leaving, inline, testId }: ToastProps): ReactElement {
  const cls = ["os-toast", "os-t-label", inline && "os-toast--inline", leaving && "is-leaving"].filter(Boolean).join(" ");
  return h("div", { className: cls, role: "status", "data-testid": testId }, glyph ? h(Glyph, { name: glyph }) : null, h("span", null, children));
}

/** How long a toast stays readable before it fades, in ms (S20's value). */
export const TOAST_MS = 1600;
const EXIT_MS = tokens.motion.exitMs;

/**
 * One toast at a time: `show("Proposal 5 created")` puts it up, it stays `holdMs`, then fades over
 * the exit duration and is gone. A second `show` replaces the first in place.
 */
export function useToast(holdMs = TOAST_MS): { message: ReactNode | null; leaving: boolean; show: (message: ReactNode) => void } {
  const [message, setMessage] = useState<ReactNode | null>(null);
  const [leaving, setLeaving] = useState(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const clear = () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  };
  const show = useCallback(
    (m: ReactNode) => {
      clear();
      setMessage(m);
      setLeaving(false);
      timers.current.push(setTimeout(() => setLeaving(true), holdMs));
      timers.current.push(setTimeout(() => setMessage(null), holdMs + EXIT_MS));
    },
    [holdMs],
  );
  useEffect(() => clear, []);
  return { message, leaving, show };
}
