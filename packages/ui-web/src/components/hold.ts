/**
 * Hold to confirm, the acknowledgement gate and the block that replaces a hold when nothing can be
 * signed. Lifted from the reference entry's hold-to-sign: the fill runs linearly from the leading
 * edge, release returns it from where it is over `motion.fastMs`, completion turns the button the
 * pass colour with "Opening wallet". Space or Enter held works the same; the pointer leaving cancels.
 * Never a confirm dialog on top of a hold.
 */
import { createElement as h, useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { holdLabels, holdProgress, parseDuration, type HoldVerb } from "../logic.ts";
import { Glyph } from "./glyph.ts";

export type HoldPhase = "idle" | "holding" | "done";

/**
 * The hold's face. Ink by default; `danger` is the stop fill (reject); `pass` is the execute hold,
 * green with the blue fill as the entry draws `.btn.go.exec`; `outlineStop` is the cancel hold, a
 * raised face with a stop outline and a stop-wash fill. Every tone turns the pass colour when done.
 */
export type HoldTone = "ink" | "danger" | "pass" | "outlineStop";

function holdClass(phase: HoldPhase, danger?: boolean, tone?: HoldTone): string {
  const t = tone ?? (danger ? "danger" : "ink");
  const mod = t === "danger" ? "os-hold--danger" : t === "pass" ? "os-hold--pass" : t === "outlineStop" ? "os-hold--outline-stop" : null;
  return ["os-btn", "os-btn--wide", "os-hold", mod, phase === "done" && "is-done"].filter(Boolean).join(" ");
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

/** The hold button as drawn, with no behaviour: for the kit page and still renders. */
export function HoldFace({ verb, object, phase = "idle", progress, danger, tone, disabled, anyway, testId }: HoldFaceProps): ReactElement {
  const l = holdLabels(verb, object, anyway);
  const text = phase === "holding" ? l.holding : phase === "done" ? l.done : l.idle;
  const cls = holdClass(phase, danger, tone);
  return h(
    "button",
    { type: "button", className: cls, disabled, "aria-label": l.accessible, "data-testid": testId, "data-phase": phase },
    h("span", { className: "os-hold__fill", style: progress === undefined ? undefined : { transform: `scaleX(${progress})` } }),
    h("span", { className: "os-hold__label" }, h(Glyph, { name: phase === "done" ? "check" : "dart" }), h("span", null, text)),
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
  /** Face tone; `danger` stays as the short form of `tone: "danger"`. */
  tone?: HoldTone;
  disabled?: boolean;
  /** "Hold to approve anyway". */
  anyway?: boolean;
  testId?: string;
}

const NORMAL_MS = 1100;
const LONG_MS = 2400;

export function HoldToConfirm({ verb, object, onConfirm, long, danger, tone, disabled, anyway, testId }: HoldToConfirmProps): ReactElement {
  const [phase, setPhase] = useState<HoldPhase>("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;
  const isLong = long ?? verb === "reject";
  const l = holdLabels(verb, object, anyway);

  const fill = () => btn.current?.querySelector<HTMLElement>(".os-hold__fill") ?? null;

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const f = fill();
    if (f) {
      // Back to empty from where it is, never from full.
      f.style.transition = `transform var(--motion-fast, 120ms) var(--motion-ease-out, cubic-bezier(.2,.7,.1,1))`;
      f.style.transform = "scaleX(0)";
    }
    progress.current = 0;
    setPhase("idle");
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current || phase === "done") return;
    const css = getComputedStyle(b).getPropertyValue(isLong ? "--motion-hold-to-confirm-long" : "--motion-hold-to-confirm");
    const duration = parseDuration(css, isLong ? LONG_MS : NORMAL_MS);
    const f = fill();
    if (f) f.style.transition = "none";
    holding.current = true;
    setPhase("holding");
    const t0 = performance.now() - progress.current * duration;
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      if (f) f.style.transform = `scaleX(${k})`;
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(18);
          } catch {
            /* no haptics on this device */
          }
        }
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    if (f) f.style.transform = "scaleX(0.002)";
    raf.current = requestAnimationFrame(step);
  }, [isLong, phase]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const text = phase === "holding" ? l.holding : phase === "done" ? l.done : l.idle;
  const cls = holdClass(phase, danger, tone);
  return h(
    "button",
    {
      ref: btn,
      type: "button",
      className: cls,
      disabled,
      "aria-label": l.accessible,
      "aria-disabled": phase === "done" || undefined,
      "data-testid": testId,
      "data-phase": phase,
      onPointerDown: (e: { button: number; pointerId: number; preventDefault(): void }) => {
        if (e.button !== 0) return;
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
    h("span", { className: "os-hold__label" }, h(Glyph, { name: phase === "done" ? "check" : "dart" }), h("span", null, text)),
  );
}

export interface AckGateProps {
  verb: HoldVerb;
  object: string;
  onConfirm: () => void;
  danger?: boolean;
  /** Starts checked; for still frames. */
  defaultChecked?: boolean;
  testId?: string;
}

/**
 * A checkbox row in the stop colour above the hold button. Until it is checked the hold is
 * disabled and reads "Hold to approve anyway"; after it, the hold runs the long duration.
 */
export function AckGate({ verb, object, onConfirm, danger, defaultChecked = false, testId }: AckGateProps): ReactElement {
  const [checked, setChecked] = useState(defaultChecked);
  const id = useId();
  return h(
    "div",
    { className: "os-gate", "data-testid": testId },
    h(
      "label",
      { className: "os-ack", htmlFor: id },
      h("input", { id, type: "checkbox", checked, onChange: (e: { target: { checked: boolean } }) => setChecked(e.target.checked), "data-testid": testId ? `${testId}-ack` : undefined }),
      h("span", null, "I read the warning above"),
    ),
    h(HoldToConfirm, { verb, object, onConfirm, long: true, danger, disabled: !checked, anyway: true, testId: testId ? `${testId}-hold` : undefined }),
  );
}

export type NothingReason = "endpoints" | "executeCheck";

const NOTHING: Record<NothingReason, string> = {
  endpoints: "Endpoints disagree. Nothing to sign.",
  executeCheck: "Execute check failed. Nothing to sign.",
};

/** Replaces the hold when the reason cannot be acknowledged. */
export function NothingToSign({ reason, testId }: { reason: NothingReason; testId?: string }): ReactElement {
  return h("div", { className: "os-block", role: "status", "data-testid": testId }, h(Glyph, { name: "x" }), h("span", null, NOTHING[reason]));
}
