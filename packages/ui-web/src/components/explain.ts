/**
 * Dotted-explain: a term with a dotted underline. Explanations live behind it, never on the
 * screen (Onyx `.term` and `.pop`). Tap or click opens a popover beside the term from 720 px
 * (light dismiss, Escape closes) and a sheet on phones.
 */
import { createElement as h, Fragment, useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tokens } from "@opensquadron/ui-tokens";
import { Sheet } from "./sheet.ts";

/** The card as drawn: a placard head and one or two short lines. */
export function ExplainCard({ title, children, testId }: { title: string; children?: ReactNode; testId?: string }): ReactElement {
  return h("div", { className: "os-explain", role: "note", "data-testid": testId }, h("span", { className: "os-explain__head" }, title), children);
}

const GUTTER = 16;
const OFFSET = 8;

export interface ExplainProps {
  /** The word on the screen: "Time lock". */
  term: string;
  /** Placard over the explanation; defaults to the term. */
  title?: string;
  children?: ReactNode;
  testId?: string;
}

function wide(): boolean {
  return typeof matchMedia === "function" && matchMedia(`(min-width: ${tokens.layout.tabletMin}px)`).matches;
}

export function Explain({ term, title, children, testId }: ExplainProps): ReactElement {
  const id = useId();
  const btn = useRef<HTMLButtonElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  // The card and the sheet live at the end of the body, so a term can sit inside any sentence.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const head = title ?? term;

  useEffect(() => {
    const p = pop.current;
    const b = btn.current;
    if (!p || !b) return;
    const place = () => {
      const r = b.getBoundingClientRect();
      const pw = p.offsetWidth || 320;
      const ph = p.offsetHeight;
      const left = Math.min(Math.max(GUTTER, r.left), window.innerWidth - pw - GUTTER);
      const below = r.bottom + OFFSET;
      const above = ph > 0 && below + ph > window.innerHeight - GUTTER;
      const top = above ? Math.max(GUTTER, r.top - OFFSET - ph) : below;
      p.style.left = `${Math.round(left)}px`;
      p.style.top = `${Math.round(top)}px`;
      p.style.transformOrigin = `${Math.round(r.left - left + r.width / 2)}px ${above ? "100%" : "0"}`;
    };
    const before = (e: Event) => {
      if ((e as Event & { newState?: string }).newState === "open") place();
    };
    const toggled = (e: Event) => {
      const isOpen = (e as Event & { newState?: string }).newState === "open";
      setOpen(isOpen);
      if (isOpen) place();
    };
    p.addEventListener("beforetoggle", before);
    p.addEventListener("toggle", toggled);
    return () => {
      p.removeEventListener("beforetoggle", before);
      p.removeEventListener("toggle", toggled);
    };
  }, [mounted]);

  return h(
    Fragment,
    null,
    h(
      "button",
      {
        ref: btn,
        "data-testid": testId,
        type: "button",
        className: "os-term",
        popoverTarget: id,
        "aria-expanded": open || sheet,
        onClick: (e: { preventDefault(): void }) => {
          if (wide()) return;
          // Phones: a sheet instead of the card.
          e.preventDefault();
          setSheet(true);
        },
      },
      term,
    ),
    mounted
      ? createPortal(
          h(
            Fragment,
            null,
            h("div", { ref: pop, id, className: "os-explain", role: "note", popover: "auto" }, h("span", { className: "os-explain__head" }, head), children),
            h(Sheet, { open: sheet, onClose: () => setSheet(false), label: head, title: head }, children),
          ),
          document.body,
        )
      : null,
  );
}
