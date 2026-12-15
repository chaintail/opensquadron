/**
 * The hold button for a rent reclaim. The kit's hold names its verb from a fixed list (approve,
 * reject, execute, cancel), and a reclaim is none of them, so this is the kit's hold with its own
 * words. Change request to D-03: add "reclaim rent" to `HoldVerb`; this file is then deleted.
 *
 * Same behaviour as the kit: the fill runs linearly from the leading edge, release returns it from
 * where it is over `motion.fastMs`, completion turns the button the pass colour, Space or Enter held
 * works the same, and the pointer leaving cancels. Never a confirm dialog on top of a hold.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Glyph, holdProgress } from "@opensquadron/ui-web";
import { W } from "./words.ts";

type HoldPhase = "idle" | "holding" | "done";

function parseDuration(css: string): number | null {
  const t = css.trim();
  const ms = /^([0-9.]+)ms$/.exec(t);
  if (ms?.[1]) return Number(ms[1]);
  const s = /^([0-9.]+)s$/.exec(t);
  return s?.[1] ? Number(s[1]) * 1000 : null;
}

export function ReclaimHold({ index, onConfirm, disabled, testId }: { index: string; onConfirm: () => void; disabled?: boolean; testId?: string }) {
  const [phase, setPhase] = useState<HoldPhase>("idle");
  const btn = useRef<HTMLButtonElement | null>(null);
  const raf = useRef(0);
  const progress = useRef(0);
  const holding = useRef(false);
  const confirm = useRef(onConfirm);
  confirm.current = onConfirm;

  const fill = () => btn.current?.querySelector<HTMLElement>(".os-hold__fill") ?? null;

  const draw = (k: number) => {
    btn.current?.style.setProperty("--os-p", String(k));
    const f = fill();
    if (f) f.style.transform = `scaleX(${k})`;
  };

  const cancel = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    cancelAnimationFrame(raf.current);
    const f = fill();
    if (f) f.style.transition = "transform var(--motion-fast) var(--motion-ease-out)";
    draw(0);
    progress.current = 0;
    setPhase("idle");
  }, []);

  const start = useCallback(() => {
    const b = btn.current;
    if (!b || b.disabled || holding.current || phase === "done") return;
    // The duration is the token role; the kit's own fallback keeps a missing property from ending the hold at once.
    const duration = parseDuration(getComputedStyle(b).getPropertyValue("--motion-hold-to-confirm")) ?? 1100;
    const f = fill();
    if (f) f.style.transition = "none";
    progress.current = 0;
    holding.current = true;
    setPhase("holding");
    const t0 = performance.now();
    const step = (now: number) => {
      if (!holding.current) return;
      const k = holdProgress(now - t0, duration);
      progress.current = k;
      draw(k);
      if (k >= 1) {
        holding.current = false;
        setPhase("done");
        confirm.current();
        return;
      }
      raf.current = requestAnimationFrame(step);
    };
    draw(0.002);
    raf.current = requestAnimationFrame(step);
  }, [phase]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cancel]);

  const text = phase === "holding" ? W.holdHolding : phase === "done" ? W.holdDone : W.holdIdle;
  const cls = ["os-btn", "os-btn--wide", "os-hold", phase === "done" && "is-done"].filter(Boolean).join(" ");
  return (
    <button
      ref={btn}
      type="button"
      className={cls}
      disabled={disabled}
      aria-label={W.holdAccessible(index)}
      aria-disabled={phase === "done" || undefined}
      data-testid={testId}
      data-phase={phase}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return;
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
      <span className="os-hold__fill" />
      <span className="os-hold__label">
        <Glyph name={phase === "done" ? "check" : "dart"} />
        <span>{text}</span>
      </span>
    </button>
  );
}
