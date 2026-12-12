/**
 * The hold button for creating a squadron. The kit's `HoldToConfirm` has verbs for approve, reject,
 * execute and cancel only; this one follows Onyx's kit `HoldToConfirm` anatomy and mechanics exactly
 * (ticks, clip-path fill driven by `--os-p` with clipped inverse label, drain over
 * `motion.holdReleaseMs`, Space or Enter held, pointer leaving cancels, Onyx haptics) and differs
 * only in its words. Change request: a `create` verb in the kit, then this file goes.
 *
 * When `waitForSheet` is set and the button sits inside an animating `.os-sheet__panel`, the hold
 * stays disabled (and marks `data-settled="false"`) until the panel's entrance animation finishes,
 * preventing a rising sheet from moving the button out from under a user's stationary pointer and
 * silently cancelling the hold.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { Glyph } from "@opensquadron/ui-web";
import { ADDED } from "./words.ts";

const NORMAL_MS = 1150;
const RELEASE_MS = 359;
const PRESS_BUZZ = 8;
const DONE_BUZZ = [10, 40, 24];

function parseMs(el: HTMLElement, prop: string, fallback: number): number {
  const raw = getComputedStyle(el).getPropertyValue(prop).trim();
  const m = /^([0-9.]+)ms$/.exec(raw);
  return m?.[1] ? Number(m[1]) : fallback;
}

function buzz(pattern: number | number[]): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  try {
    navigator.vibrate(pattern);
  } catch {
    // No haptics on this device.
  }
}

export function HoldCreate({
  label,
  accessible,
  onConfirm,
  disabled,
  waitForSheet = false,
  testId,
}: {
  label: string;
  accessible: string;
  onConfirm: () => void;
  disabled?: boolean;
  waitForSheet?: boolean;
  testId?: string;
}) {
  const [phase, setPhase] = useState<"idle" | "holding" | "done">("idle");
  const [settled, setSettled] = useState(!waitForSheet);
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const draw = (k: number) => {
    btn.current?.style.setProperty("--os-p", String(k));
  };

  useLayoutEffect(() => {
    if (!waitForSheet) {
      setSettled(true);
      return;
    }
    const panel = btn.current?.closest<HTMLElement>(".os-sheet__panel") ?? null;
    if (!panel || typeof panel.getAnimations !== "function") {
      setSettled(true);
      return;
    }
    const dialog = panel.closest<HTMLDialogElement>("dialog.os-sheet");
    let live = true;
    let frame = 0;
    const check = () => {
      if (!live) return;
      if (dialog && !dialog.open) {
        frame = requestAnimationFrame(check);
        return;
      }
      const running = panel.getAnimations().filter((a) => a.playState === "running");
      if (running.length === 0) {
        setSettled(true);
        return;
      }
      void Promise.allSettled(running.map((a) => a.finished)).then(() => {
        if (live) setSettled(true);
      });
    };
    check();
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [waitForSheet]);

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const b = btn.current;
    const from = progress.current;
    const full = b ? parseMs(b, "--motion-hold-release", RELEASE_MS) : RELEASE_MS;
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
    const total = parseMs(b, "--motion-hold-to-confirm", NORMAL_MS);
    holding.current = true;
    setPhase("holding");
    buzz(PRESS_BUZZ);
    // A second tap always starts a full hold, even during the release animation.
    progress.current = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      if (!holding.current) return;
      if (b.disabled || document.hidden || !b.isConnected) { cancel(); return; }
      const k = Math.min(1, Math.max(0, (now - t0) / total));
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
    draw(Math.max(progress.current, 0.002));
    raf.current = requestAnimationFrame(step);
  }, [phase, cancel]);

  const isDisabled = Boolean(disabled) || !settled;
  useLayoutEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      holding.current = false;
      cancelAnimationFrame(raf.current);
    };
  }, [cancel]);
  useEffect(() => {
    if (isDisabled) cancel();
  }, [isDisabled, cancel]);

  const text = phase === "holding" ? ADDED.keepHolding : phase === "done" ? ADDED.openingWallet : label;
  const glyph = phase === "done" ? "check" : "finger";
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      start();
    }
  };
  return (
    <button
      ref={btn}
      type="button"
      className={`os-btn os-btn--wide os-hold${phase === "done" ? " is-done" : ""}`}
      disabled={isDisabled}
      aria-label={accessible}
      aria-roledescription="hold to confirm"
      aria-disabled={phase === "done" || undefined}
      data-testid={testId}
      data-phase={phase}
      data-settled={settled ? "true" : "false"}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
        if (!e.isPrimary || e.button !== 0) return;
        e.preventDefault();
        if (btn.current?.hasPointerCapture?.(e.pointerId)) btn.current.releasePointerCapture(e.pointerId);
        btn.current?.focus({ preventScroll: true });
        start();
      }}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
      onKeyDown={onKey}
      onKeyUp={(e) => (e.key === " " || e.key === "Enter") && cancel()}
      onBlur={cancel}
      onClick={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="os-hold__fill" />
      <span className="os-hold__ticks" aria-hidden="true" />
      <span className="os-hold__label">
        <Glyph name={glyph} />
        <span>{text}</span>
      </span>
      <span className="os-hold__label os-hold__label--on" aria-hidden="true">
        <Glyph name={glyph} />
        <span data-label={text} />
      </span>
    </button>
  );
}
