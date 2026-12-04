/**
 * Sheet: a bottom sheet on phones, a centred dialog from 900 px (width `layout.dialogWidth`).
 * Built on the native modal dialog, so focus stays inside and returns to the opener on close.
 *
 * Motion: opacity leads by 40 ms, then a 24 px rise over `motion.sheetMs` (desktop: scale from
 * 0.96); exit is shorter, `motion.exitMs`, by a 12 px offset. On phones the grab handle drags the
 * sheet; release past a quarter of its height or faster than 0.5 px/ms closes it with the finger's
 * speed carried into the close, otherwise it settles back from where it is.
 */
import { createElement as h, useEffect, useRef, type ReactElement, type ReactNode } from "react";
import { IconButton } from "./button.ts";
import { keepUnits } from "../format/number.ts";

export interface SheetSurfaceProps {
  /** The placard by verb: "Approve". */
  title?: string;
  /** "#3", in mono. */
  meta?: string;
  /** One line under the head. */
  heading?: string;
  onClose?: () => void;
  /** Drawn in place on a page instead of in a dialog. */
  inline?: boolean;
  onGrab?: (e: PointerEventLike) => void;
  children?: ReactNode;
  testId?: string;
}

export interface PointerEventLike {
  pointerId: number;
  clientY: number;
  timeStamp: number;
  currentTarget: EventTarget | null;
  preventDefault(): void;
}

/** The sheet panel as drawn: grab handle (phones), head, heading and body. */
export function SheetSurface({ title, meta, heading, onClose, inline, onGrab, children, testId }: SheetSurfaceProps): ReactElement {
  return h(
    "div",
    { className: inline ? "os-sheet__panel os-sheet__panel--inline" : "os-sheet__panel", "data-testid": testId },
    inline ? null : h("div", { className: "os-sheet__grab", "aria-hidden": true, onPointerDown: onGrab }),
    title || meta || onClose
      ? h(
          "div",
          { className: "os-sheet__head" },
          title ? h("span", { className: "os-t-placard" }, title) : null,
          meta ? h("span", { className: "os-sheet__meta" }, meta) : null,
          onClose ? h(IconButton, { glyph: "close", label: "Close", onClick: onClose, className: "os-sheet__close" }) : null,
        )
      : null,
    heading ? h("h2", { className: "os-sheet__title" }, keepUnits(heading)) : null,
    h("div", { className: "os-sheet__body" }, children),
  );
}

export interface SheetProps extends Omit<SheetSurfaceProps, "inline" | "onGrab" | "onClose"> {
  open: boolean;
  onClose: () => void;
  /** False while a wallet or a send is in flight: Escape, the scrim and the drag do nothing. */
  dismissible?: boolean;
  /** Accessible name of the dialog: "Sign proposal 3". */
  label: string;
}

function ms(el: Element, name: string, fallback: number): number {
  const raw = getComputedStyle(el).getPropertyValue(name).trim();
  const m = /^([0-9.]+)ms$/.exec(raw);
  return m?.[1] ? Number(m[1]) : fallback;
}

export function Sheet({ open, onClose, dismissible = true, label, testId, ...surface }: SheetProps): ReactElement {
  const dlg = useRef<HTMLDialogElement | null>(null);
  const dragClosed = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  const canDismiss = useRef(dismissible);
  canDismiss.current = dismissible;

  useEffect(() => {
    const d = dlg.current;
    if (!d) return;
    const root = document.documentElement;
    if (open && !d.open) {
      d.classList.remove("is-closing", "is-settled", "is-dragging");
      const p = d.querySelector<HTMLElement>(".os-sheet__panel");
      if (p) p.style.transform = "";
      d.showModal();
      root.style.overflow = "hidden";
      return;
    }
    if (!open && d.open) {
      root.style.overflow = "";
      if (dragClosed.current) {
        dragClosed.current = false;
        d.close();
        return;
      }
      d.classList.remove("is-settled");
      d.classList.add("is-closing");
      const t = setTimeout(() => {
        d.classList.remove("is-closing");
        d.close();
      }, ms(d, "--motion-exit", 200) + 40);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  useEffect(() => () => void (document.documentElement.style.overflow = ""), []);

  const onGrab = (e: PointerEventLike) => {
    const d = dlg.current;
    const panel = d?.querySelector<HTMLElement>(".os-sheet__panel");
    const handle = e.currentTarget as HTMLElement | null;
    if (!d || !panel || !handle || !canDismiss.current) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    d.classList.add("is-dragging", "is-settled");
    const y0 = e.clientY;
    const samples: { y: number; t: number }[] = [{ y: e.clientY, t: e.timeStamp }];
    let dy = 0;
    const move = (ev: PointerEvent) => {
      const raw = ev.clientY - y0;
      dy = raw >= 0 ? raw : raw / 4; // resists upward
      panel.style.transition = "none";
      panel.style.transform = `translateY(${Math.round(dy)}px)`;
      samples.push({ y: ev.clientY, t: ev.timeStamp });
      while (samples.length > 2 && ev.timeStamp - (samples[0]?.t ?? 0) > 80) samples.shift();
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      const a = samples[0];
      const b = samples[samples.length - 1];
      const velocity = a && b && b.t > a.t ? (b.y - a.y) / (b.t - a.t) : 0;
      const height = panel.getBoundingClientRect().height;
      d.classList.remove("is-dragging");
      if (dy > height * 0.25 || velocity > 0.5) {
        const remaining = Math.max(0, height - dy);
        const duration = Math.min(250, Math.max(120, velocity > 0 ? remaining / velocity : 250));
        panel.style.transition = `transform ${Math.round(duration)}ms cubic-bezier(.2,.7,.1,1), opacity ${Math.round(duration)}ms linear`;
        panel.style.transform = `translateY(${Math.round(height)}px)`;
        panel.style.opacity = "0";
        dragClosed.current = true;
        setTimeout(() => {
          panel.style.opacity = "";
          close.current();
        }, duration);
      } else {
        panel.style.transition = `transform ${ms(d, "--motion-normal", 250)}ms var(--motion-ease-out, cubic-bezier(.2,.7,.1,1))`;
        panel.style.transform = "translateY(0px)";
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  return h(
    "dialog",
    {
      ref: dlg,
      className: "os-sheet",
      "aria-label": label,
      "data-testid": testId,
      onCancel: (e: { preventDefault(): void }) => {
        e.preventDefault();
        if (canDismiss.current) close.current();
      },
      onClick: (e: { target: EventTarget; currentTarget: EventTarget }) => {
        if (e.target === e.currentTarget && canDismiss.current) close.current();
      },
      onAnimationEnd: (e: { target: EventTarget; animationName: string }) => {
        const d = dlg.current;
        if (d && (e.animationName === "os-rise" || e.animationName === "os-scale-in") && !d.classList.contains("is-closing")) d.classList.add("is-settled");
      },
    },
    h(SheetSurface, { ...surface, onClose: dismissible ? onClose : undefined, onGrab }),
  );
}
