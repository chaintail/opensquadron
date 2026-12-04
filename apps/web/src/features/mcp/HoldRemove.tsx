/**
 * "Remove" as a hold: the kit's hold button speaks of signing ("Opening wallet") and has no
 * outline-danger form, so this one is bridged here (a change request to D-03). Same rules as the
 * kit's: the fill starts in the frame of the press and runs linearly over `motion.holdToConfirmMs`;
 * letting go early returns it over `motion.fastMs`; Space or Enter held works the same; the pointer
 * leaving cancels; never a confirm dialog on top of it. A tap that is too short teaches the
 * gesture by reading "Hold to remove" for a moment.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { holdProgress } from "@opensquadron/ui-web";
import { Dots } from "../connect/bridge/ui.tsx";
import { cssMs } from "./model.ts";

type Phase = "idle" | "holding";

const HINT_MS = 1600;

export function HoldRemove({ name, busy, disabled, onConfirm, testId }: { name: string; busy?: boolean; disabled?: boolean; onConfirm: () => void; testId?: string }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [hint, setHint] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const fill = () => btn.current?.querySelector<HTMLElement>(".s27-hold__fill") ?? null;

  const reset = useCallback(() => {
    progress.current = 0;
    const f = fill();
    if (f) {
      f.style.transition = "none";
      f.style.transform = "scaleX(0)";
    }
  }, []);

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const f = fill();
    if (f) {
      f.style.transition = "transform var(--motion-fast) var(--motion-ease-out)";
      f.style.transform = "scaleX(0)";
    }
    progress.current = 0;
    setPhase("idle");
    setHint(true);
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current) return;
    const duration = cssMs(getComputedStyle(b).getPropertyValue("--motion-hold-to-confirm"), 1100);
    const f = fill();
    if (f) f.style.transition = "none";
    holding.current = true;
    setHint(false);
    setPhase("holding");
    const t0 = performance.now();
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      if (f) f.style.transform = `scaleX(${k})`;
      if (k >= 1) {
        holding.current = false;
        setPhase("idle");
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(18);
          } catch {
            // No haptics on this device.
          }
        }
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    // Visible in the same frame as the press.
    if (f) f.style.transform = "scaleX(0.002)";
    raf.current = requestAnimationFrame(step);
  }, []);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (!hint) return undefined;
    const t = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(t);
  }, [hint]);
  useEffect(() => {
    if (!busy) reset();
  }, [busy, reset]);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const label = phase === "holding" ? "Keep holding" : hint ? "Hold to remove" : "Remove";
  return (
    <button
      ref={btn}
      type="button"
      className="os-btn os-btn--small os-btn--stop-outline s27-hold"
      disabled={disabled || busy}
      aria-label={`Hold to remove ${name}`}
      aria-busy={busy || undefined}
      data-testid={testId}
      data-phase={busy ? "busy" : phase}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (btn.current?.hasPointerCapture?.(e.pointerId)) btn.current.releasePointerCapture(e.pointerId);
        btn.current?.focus({ preventScroll: true });
        start();
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onBlur={cancel}
      onKeyDown={(e) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") cancel();
      }}
      onClick={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="s27-hold__fill" />
      <span className="s27-hold__label">
        {busy ? <Dots /> : <span>{label}</span>}
      </span>
    </button>
  );
}
