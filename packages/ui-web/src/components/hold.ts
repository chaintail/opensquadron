/**
 * Hold to confirm, the acknowledgement guard and the locked hold, lifted from Onyx's `.hold`,
 * `.guard` and `.holdhint`.
 *
 * The hold is 64 px (`layout.holdHeight`) on `surface.inset` with a `line.emphasis` ring and 10 px
 * ticks. Pressing reveals an accent fill from the leading edge (darker ticks on it) over
 * `motion.holdToConfirmMs` (1150 ms; `motion.holdToConfirmLongMs` after an acknowledgement and for
 * reject); a second copy of the label, clipped to the fill, reads in `text.inverse`. Released
 * early, the fill drains from where it is at the fill time divided by 3.2 (`motion.holdReleaseMs`
 * for a full drain). Done turns the fill the cleared hue. Space or Enter held works the same; the
 * pointer leaving cancels. Never a confirm dialog on top of a hold.
 */
import { createElement as h, Fragment, useCallback, useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import { holdLabels, holdProgress, parseDuration, type HoldVerb } from "../logic.ts";
import { Glyph } from "./glyph.ts";

export type HoldPhase = "idle" | "holding" | "done";

/**
 * The hold's fill. `ink` (default) fills with the accent; `danger` with the stop hue (reject);
 * `pass` with the cleared hue (execute); `outlineStop` is the cancel hold, ringed and worded in the
 * stop hue with a stop fill. Every tone fills the cleared hue when done.
 */
export type HoldTone = "ink" | "danger" | "pass" | "outlineStop";

function holdClass(phase: HoldPhase, danger?: boolean, tone?: HoldTone): string {
  const t = tone ?? (danger ? "danger" : "ink");
  const mod = t === "danger" ? "os-hold--danger" : t === "pass" ? "os-hold--pass" : t === "outlineStop" ? "os-hold--outline-stop" : null;
  return ["os-btn", "os-btn--wide", "os-hold", mod, phase === "done" && "is-done"].filter(Boolean).join(" ");
}

/** The two labels: the one on the face and its inverse copy, clipped to the fill. */
function labels(text: string, phase: HoldPhase): ReactElement[] {
  const g = phase === "done" ? "check" : "finger";
  return [
    h("span", { key: "t", className: "os-hold__ticks", "aria-hidden": true }),
    h("span", { key: "l", className: "os-hold__label" }, h(Glyph, { name: g }), h("span", null, text)),
    // The inverse copy draws its words from an attribute, so the button's text stays one label.
    h("span", { key: "o", className: "os-hold__label os-hold__label--on", "aria-hidden": true }, h(Glyph, { name: g }), h("span", { "data-label": text })),
  ];
}

export interface HoldFaceProps {
  verb: HoldVerb;
  object: string;
  phase?: HoldPhase;
  /** Fill fraction 0..1 drawn as-is; for still frames. Live holds drive the fill directly. */
  progress?: number;
  danger?: boolean;
  tone?: HoldTone;
  disabled?: boolean;
  anyway?: boolean;
  testId?: string;
}

/** The hold as drawn, with no behaviour: for the kit page and still renders. */
export function HoldFace({ verb, object, phase = "idle", progress, danger, tone, disabled, anyway, testId }: HoldFaceProps): ReactElement {
  const l = holdLabels(verb, object, anyway);
  const text = phase === "holding" ? l.holding : phase === "done" ? l.done : l.idle;
  const p = phase === "done" ? 1 : (progress ?? 0);
  return h(
    "button",
    { type: "button", className: holdClass(phase, danger, tone), disabled, "aria-label": l.accessible, "data-testid": testId, "data-phase": phase, style: { ["--os-p" as string]: p } },
    h("span", { className: "os-hold__fill" }),
    ...labels(text, phase),
  );
}

export interface HoldToConfirmProps {
  verb: HoldVerb;
  /** The object in the accessible name: "proposal 3". */
  object: string;
  onConfirm: () => void;
  /** Long hold (`motion.holdToConfirmLongMs`): after an acknowledgement, and always for reject. */
  long?: boolean;
  danger?: boolean;
  /** Fill tone; `danger` stays as the short form of `tone: "danger"`. */
  tone?: HoldTone;
  disabled?: boolean;
  /** "Hold to approve anyway". */
  anyway?: boolean;
  /** One short line under the hold (Onyx's `.holdhint`). */
  hint?: ReactNode;
  testId?: string;
}

/** Onyx's haptics (`bindHold`): a tap at the press, a double pulse at completion. */
const PRESS_BUZZ = 8;
const DONE_BUZZ = [10, 40, 24];

function buzz(pattern: number | number[]): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(pattern);
  } catch {
    /* no haptics on this device */
  }
}

const NORMAL_MS = 1150;
const LONG_MS = 2300;
const RELEASE_MS = 359;

export function HoldToConfirm({ verb, object, onConfirm, long, danger, tone, disabled, anyway, hint, testId }: HoldToConfirmProps): ReactElement {
  const [phase, setPhase] = useState<HoldPhase>("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;
  const isLong = long ?? verb === "reject";
  const l = holdLabels(verb, object, anyway);

  /** Draws the fill and the clipped label at `k`, in the same frame (both clip to `--os-p`). */
  const draw = (k: number) => {
    btn.current?.style.setProperty("--os-p", String(k));
  };

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    // Drain from where it is, never from full: a full drain takes the fill time divided by 3.2.
    const b = btn.current;
    const from = progress.current;
    const full = b ? parseDuration(getComputedStyle(b).getPropertyValue("--motion-hold-release"), RELEASE_MS) : RELEASE_MS;
    const span = Math.max(1, from * full);
    const t0 = performance.now();
    const drain = (now: number) => {
      const k = Math.max(0, from * (1 - (now - t0) / span));
      progress.current = k;
      draw(k);
      if (k > 0 && !holding.current) raf.current = requestAnimationFrame(drain);
    };
    raf.current = requestAnimationFrame(drain);
    setPhase("idle");
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current || phase === "done") return;
    cancelAnimationFrame(raf.current);
    const css = getComputedStyle(b).getPropertyValue(isLong ? "--motion-hold-to-confirm-long" : "--motion-hold-to-confirm");
    const duration = parseDuration(css, isLong ? LONG_MS : NORMAL_MS);
    progress.current = 0;
    holding.current = true;
    setPhase("holding");
    buzz(PRESS_BUZZ);
    const t0 = performance.now();
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      draw(k);
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        buzz(DONE_BUZZ);
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    // The fill answers in the frame of the press.
    draw(0.002);
    raf.current = requestAnimationFrame(step);
  }, [isLong, phase]);

  // The next step can replace the button before the finger lifts. Chromium
  // then synthesizes a tap on whatever occupies those coordinates. Cancel only
  // this touch sequence's compatibility click. Pointer and key events still
  // handle progress, slide-off and cancellation.
  useEffect(() => {
    const button = btn.current;
    if (!button) return;
    const suppressTap = (event: TouchEvent) => {
      if (event.cancelable && !button.disabled) event.preventDefault();
    };
    button.addEventListener("touchstart", suppressTap, { passive: false });
    return () => button.removeEventListener("touchstart", suppressTap);
  }, []);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);
  useEffect(() => {
    cancel();
  }, [isLong, verb, object, cancel]);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const onVisibility = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cancel]);

  const text = phase === "holding" ? l.holding : phase === "done" ? l.done : l.idle;
  const button = h(
    "button",
    {
      ref: btn,
      type: "button",
      className: holdClass(phase, danger, tone),
      disabled,
      "aria-label": l.accessible,
      "aria-roledescription": "hold to confirm",
      "aria-disabled": phase === "done" || undefined,
      "data-testid": testId,
      "data-phase": phase,
      onPointerDown: (e: { button: number; isPrimary?: boolean; pointerId: number; preventDefault(): void }) => {
        if (e.button !== 0 || e.isPrimary === false) return;
        e.preventDefault();
        // Touch captures the pointer to the button; release it so sliding off cancels.
        if (btn.current?.hasPointerCapture?.(e.pointerId)) btn.current.releasePointerCapture(e.pointerId);
        btn.current?.focus({ preventScroll: true });
        start();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
      onBlur: cancel,
      onKeyDown: (e: { key: string; repeat: boolean; preventDefault(): void }) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start();
        }
      },
      onKeyUp: (e: { key: string }) => {
        if (e.key === " " || e.key === "Enter") cancel();
      },
      onClick: (e: { preventDefault(): void }) => e.preventDefault(),
      onContextMenu: (e: { preventDefault(): void }) => e.preventDefault(),
    },
    h("span", { className: "os-hold__fill" }),
    ...labels(text, phase),
  );
  if (hint === undefined) return button;
  return h(Fragment, null, button, h("p", { className: "os-holdhint" }, hint));
}

export interface AckGateProps {
  verb: HoldVerb;
  object: string;
  onConfirm: () => void;
  /** The warning is a stop (a contradicted simulation): the guard takes the stop hue, not caution. */
  danger?: boolean;
  /** Starts checked; for still frames. */
  defaultChecked?: boolean;
  testId?: string;
}

/**
 * Onyx's guard above the hold: a panel on the warning's wash with a ring in its hue and a 28 px
 * box that fills when ticked. Until it is ticked the hold is locked and reads "Hold to approve
 * anyway"; after it, the hold runs the long duration.
 */
export function AckGate({ verb, object, onConfirm, danger, defaultChecked = false, testId }: AckGateProps): ReactElement {
  const [checked, setChecked] = useState(defaultChecked);
  const id = useId();
  return h(
    "div",
    { className: "os-gate", "data-testid": testId },
    h(
      "label",
      { className: danger ? "os-guard os-guard--stop" : "os-guard", htmlFor: id, "data-checked": checked || undefined },
      h("input", { id, type: "checkbox", className: "os-guard__input", checked, onChange: (e: { target: { checked: boolean } }) => setChecked(e.target.checked), "data-testid": testId ? `${testId}-ack` : undefined }),
      h("span", { className: "os-guard__box", "aria-hidden": true }, h(Glyph, { name: "check" })),
      h("span", { className: "os-guard__text" }, "I read the warning above"),
    ),
    h(HoldToConfirm, { verb, object, onConfirm, long: true, danger, disabled: !checked, anyway: true, testId: testId ? `${testId}-hold` : undefined }),
  );
}

export type NothingReason = "endpoints" | "executeCheck";

const NOTHING: Record<NothingReason, string> = {
  endpoints: "Endpoints disagree. Nothing to sign.",
  executeCheck: "Execute check failed. Nothing to sign.",
};

/** The locked hold: drawn at 42% with no words, the reason under it. It cannot be acknowledged. */
export function NothingToSign({ reason, testId }: { reason: NothingReason; testId?: string }): ReactElement {
  return h(
    "div",
    { className: "os-nothing", role: "status", "data-testid": testId },
    h("span", { className: "os-hold os-hold--locked", "aria-hidden": true }, h("span", { className: "os-hold__ticks" }), h("span", { className: "os-hold__label" }, h(Glyph, { name: "finger" }))),
    h("p", { className: "os-holdhint" }, NOTHING[reason]),
  );
}
