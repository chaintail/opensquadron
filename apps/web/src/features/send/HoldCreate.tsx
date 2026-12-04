/**
 * The hold button for creating a proposal. The kit's `HoldToConfirm` has verbs for approve, reject,
 * execute and cancel only; this one follows its mechanics exactly (fill from the leading edge in the
 * first frame, release returns from where it is, Space or Enter held, pointer leaving cancels) and
 * differs in its words. Change request: a `create` verb in the kit, then this file goes.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { Glyph } from "@opensquadron/ui-web";
import { ADDED } from "./words.ts";

const FALLBACK_MS = 1100;

function duration(el: HTMLElement): number {
  const raw = getComputedStyle(el).getPropertyValue("--motion-hold-to-confirm").trim();
  const m = /^([0-9.]+)ms$/.exec(raw);
  return m?.[1] ? Number(m[1]) : FALLBACK_MS;
}

export function HoldCreate({ label, accessible, onConfirm, disabled, testId }: { label: string; accessible: string; onConfirm: () => void; disabled?: boolean; testId?: string }) {
  const [phase, setPhase] = useState<"idle" | "holding" | "done">("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const fill = () => btn.current?.querySelector<HTMLElement>(".os-hold__fill") ?? null;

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
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current || phase === "done") return;
    const total = duration(b);
    const f = fill();
    if (f) f.style.transition = "none";
    holding.current = true;
    setPhase("holding");
    const t0 = performance.now() - progress.current * total;
    const step = (now: number) => {
      if (!holding.current) return;
      const k = Math.min(1, Math.max(0, (now - t0) / total));
      progress.current = k;
      if (f) f.style.transform = `scaleX(${k})`;
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        try {
          navigator.vibrate?.(18);
        } catch {
          // No haptics on this device.
        }
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    if (f) f.style.transform = "scaleX(0.002)";
    raf.current = requestAnimationFrame(step);
  }, [phase]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const text = phase === "holding" ? ADDED.keepHolding : phase === "done" ? ADDED.openingWallet : label;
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
      disabled={disabled}
      aria-label={accessible}
      data-testid={testId}
      data-phase={phase}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0) return;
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
      <span className="os-hold__label">
        <Glyph name={phase === "done" ? "check" : "dart"} />
        <span>{text}</span>
      </span>
    </button>
  );
}
