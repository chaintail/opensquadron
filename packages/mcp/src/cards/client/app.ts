/**
 * The card's run-time: reads the tool result from the host, builds the tree, mounts it with text-only DOM
 * writes and wires the few actions (open a link, ask the model, the press and hold of C4).
 *
 * Host surface used, all optional so a card still renders without it: `window.openai.toolOutput`,
 * `toolResponseMetadata`, `widgetState`, `theme`, `callTool`, `sendFollowUpMessage`, `openExternal`,
 * `setWidgetState`, `notifyIntrinsicHeight`, and the `openai:set_globals` event. Unchecked until a ChatGPT
 * session runs them: G-MCP1 settles it.
 *
 * `CARD_KIND` and `WORDING_TABLE` are written in front of this script by the template builder.
 */
import type { CardData, CardId } from "@opensquadron/contracts/agentic";
import type { WordingTable } from "@opensquadron/contracts";
import { connectFrame } from "./bridge.ts";
import { DRAFT_IDLE, cardView, draftExpiry, submitMode } from "./views.ts";
import type { CardEnv, DraftUi } from "./views.ts";
import { mountNode } from "./vnode.ts";
import { holdProgress, parseDuration } from "./hold.ts";

declare const CARD_KIND: CardId;
declare const WORDING_TABLE: WordingTable;

export interface Host {
  toolOutput?: unknown;
  toolResponseMetadata?: Record<string, unknown> | null;
  widgetState?: { draftId?: string; draftUi?: Partial<DraftUi> } | null;
  theme?: string;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  sendFollowUpMessage?: (m: { prompt: string }) => Promise<void> | void;
  openExternal?: (o: { href: string }) => void;
  setWidgetState?: (s: unknown) => Promise<void> | void;
  notifyIntrinsicHeight?: (h: number) => void;
}

let frame: Host | undefined;

/** The host speaks light/dark, while the shared tokens use day/night. */
export function cardTheme(theme?: string): "day" | "night" {
  return theme === "dark" ? "night" : "day";
}

function host(): Host {
  return ((window as unknown as { openai?: Host }).openai ?? frame ?? {}) as Host;
}

const PHASES = ["idle", "holding", "submitting", "done", "failed"] as const;

/** The state a card may restore: whitelisted fields only, a pending submit becomes idle. */
export function restoreUi(raw: Partial<DraftUi> | null | undefined): DraftUi {
  const phase = PHASES.find((p) => p === raw?.phase) ?? "idle";
  const ui: DraftUi = { ack: raw?.ack === true, phase: phase === "submitting" ? "idle" : phase, hold: typeof raw?.hold === "number" ? Math.min(1, Math.max(0, raw.hold)) : 0 };
  if (raw?.result && typeof raw.result.link === "string") ui.result = { link: raw.result.link, ...(typeof raw.result.index === "string" ? { index: raw.result.index } : {}) };
  if (typeof raw?.reason === "string") ui.reason = raw.reason.slice(0, 120);
  if (typeof raw?.walletLink === "string") ui.walletLink = raw.walletLink;
  return ui;
}

/** The result of `submit_proposal` in whichever shape the host hands it back. */
export function readSubmitResult(res: unknown): { outcome?: string; link?: string; index?: string; reason?: string; error: boolean } {
  let r: unknown = res;
  if (r && typeof r === "object" && "structuredContent" in r && (r as { structuredContent?: unknown }).structuredContent) r = (r as { structuredContent: unknown }).structuredContent;
  else if (r && typeof r === "object" && "result" in r && typeof (r as { result?: unknown }).result === "string") {
    try {
      r = JSON.parse((r as { result: string }).result);
    } catch {
      return { error: true };
    }
  }
  if (!r || typeof r !== "object") return { error: true };
  const o = r as Record<string, unknown>;
  if (o.isError === true) return { error: true };
  const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  return { outcome: text(o.outcome), link: text(o.link), index: text(o.index), reason: text(o.reason), error: o.outcome !== "proposed" && o.outcome !== "openInApp" };
}

function cssMs(name: string, fallback: number): number {
  return parseDuration(getComputedStyle(document.documentElement).getPropertyValue(name), fallback);
}

function envNow(): CardEnv {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string): string => css.getPropertyValue(name).trim();
  return {
    now: Date.now(),
    wording: WORDING_TABLE,
    paths: { mark: ["--mark-darts-north", "--mark-darts-west", "--mark-darts-east", "--mark-darts-south"].map(read), dart: read("--signer-dart") },
  };
}

function boot(): void {
  const root = document.getElementById("card");
  if (!root) return;
  let ui: DraftUi = { ...DRAFT_IDLE };
  let activeId: string | undefined;
  let revision = 0;
  let timer: number | undefined;

  const readData = (): CardData | null => {
    const d = host().toolOutput as { kind?: unknown } | null | undefined;
    return d && typeof d === "object" && d.kind === CARD_KIND ? (d as CardData) : null;
  };

  const identify = () => {
    const data = readData();
    return data?.kind === "draft" ? data.draftId : undefined;
  };

  const report = (): void => {
    const hgt = Math.ceil(document.documentElement.getBoundingClientRect().height);
    host().notifyIntrinsicHeight?.(hgt);
  };

  const fit = (): void => {
    for (const el of root.querySelectorAll<HTMLElement>("[data-fit=narrow]")) {
      el.classList.remove("narrow", "tight");
      if (el.scrollWidth > el.clientWidth) el.classList.add("narrow");
      if (el.scrollWidth > el.clientWidth) el.classList.add("tight");
    }
    for (const box of root.querySelectorAll<HTMLElement>("[data-fit=metrics]")) {
      box.classList.remove("narrow", "tight");
      const wraps = (): boolean => new Set([...box.children].map((c) => (c as HTMLElement).offsetTop)).size > 1;
      if (wraps()) box.classList.add("narrow");
      if (wraps()) box.classList.add("tight");
    }
    for (const box of root.querySelectorAll<HTMLElement>("[data-fit=pills]")) {
      const pills = [...box.querySelectorAll<HTMLElement>(".pill:not(.pill-more)")];
      for (const p of pills) p.hidden = false;
      box.querySelector(".pill-more")?.remove();
      const rowCount = (items: HTMLElement[]): number => new Set(items.map((p) => p.offsetTop)).size;
      if (rowCount(pills) <= 2) continue;
      const more = document.createElement("span");
      more.className = "pill pill-more pill-stop type-tag";
      more.setAttribute("data-testid", "c1-breaches-more");
      box.appendChild(more);
      let shown = pills.length;
      while (shown > 0) {
        shown -= 1;
        pills[shown]!.hidden = true;
        more.textContent = `+${pills.length - shown}`;
        if (rowCount([...pills.slice(0, shown), more]) <= 2) break;
      }
    }
  };

  const render = (): void => {
    const d = readData();
    const theme = host().theme;
    document.documentElement.setAttribute("data-theme", cardTheme(theme));
    if (!d) {
      root.replaceChildren();
      report();
      return;
    }
    try {
      root.replaceChildren(mountNode(document, cardView(d, envNow(), ui)));
    } catch {
      root.replaceChildren();
    }
    fit();
    report();
  };

  const persist = (): void => {
    if (ui.phase === "holding" || ui.phase === "submitting") return;
    void host().setWidgetState?.({ draftId: activeId, draftUi: { ack: ui.ack, phase: ui.phase, hold: 0, result: ui.result, reason: ui.reason, walletLink: ui.walletLink } });
  };

  // ---- actions ----

  root.addEventListener("click", (ev) => {
    const el = (ev.target as Element | null)?.closest<HTMLElement>("[data-action]");
    if (!el) return;
    if (el.dataset.testid === "c4-wallet-link") {
      const d = readData();
      if (!d || d.kind !== "draft" || d.draftId !== activeId || Date.now() >= d.expiresAt) {
        ev.preventDefault(); render(); return;
      }
    }
    if (el.dataset.action === "open") {
      const href = el.dataset.href;
      if (href && host().openExternal) {
        ev.preventDefault();
        host().openExternal?.({ href });
      }
    } else if (el.dataset.action === "followup") {
      const prompt = el.dataset.prompt;
      if (prompt) void host().sendFollowUpMessage?.({ prompt });
    }
  });

  root.addEventListener("change", (ev) => {
    const el = ev.target as HTMLInputElement | null;
    if (el?.dataset.action === "ack") {
      ui = { ...ui, ack: el.checked };
      render();
      persist();
    }
  });

  let raf = 0;
  let started = 0;
  let duration = 0;
  let holding: HTMLElement | null = null;

  const setHoldLabel = (btn: HTMLElement, text: string): void => {
    const label = btn.querySelector(".hold-label");
    if (label) label.textContent = text;
  };

  const finishHold = async (): Promise<void> => {
    const d = readData();
    const ready = d?.kind === "draft" && d.draftId === activeId && submitMode(d, envNow()) === "hold"
      && (d.verdict !== "stop" || ui.ack) && holding?.isConnected && !document.hidden;
    holding = null;
    if (!ready) { ui = { ...DRAFT_IDLE }; render(); return; }
    const current = revision;
    ui = { ...ui, phase: "submitting", hold: 1 };
    render();
    (navigator as { vibrate?: (n: number) => boolean }).vibrate?.(10);
    const meta = host().toolResponseMetadata ?? {};
    const code = meta["opensquadron/confirmCode"];
    const draftId = meta["opensquadron/draftId"];
    const fail = (reason: string): void => {
      if (revision !== current) return;
      ui = { ...ui, phase: "failed", hold: 0, reason };
      render();
      persist();
    };
    if (typeof code !== "string" || !code || !host().callTool || draftId !== d.draftId ||
        meta["opensquadron/expiresAt"] !== d.expiresAt) return fail("Review a fresh draft before submitting.");
    try {
      const res = readSubmitResult(await host().callTool?.("submit_proposal", { multisig: d.multisig, draftId, confirmCode: code }));
      if (revision !== current) return;
      if (res.error) return fail(res.reason?.slice(0, 120) ?? "Could not submit.");
      if (res.outcome === "openInApp") {
        ui = { ...ui, phase: "idle", hold: 0, walletLink: res.link ?? d.link };
      } else {
        ui = { ...ui, phase: "done", hold: 0, result: { link: res.link ?? d.link, ...(res.index !== undefined ? { index: res.index } : {}) } };
      }
      render();
      persist();
    } catch {
      fail("Could not submit.");
    }
  };

  const tickHold = (): void => {
    if (!holding) return;
    const p = holdProgress(performance.now() - started, duration);
    const fill = holding.querySelector<HTMLElement>(".hold-fill");
    if (fill) fill.style.transform = `scaleX(${p})`;
    if (p >= 1) void finishHold();
    else raf = requestAnimationFrame(tickHold);
  };

  const beginHold = (btn: HTMLElement): void => {
    if (holding || (btn as HTMLButtonElement).disabled) return;
    holding = btn;
    duration = btn.dataset.long === "1" ? cssMs("--motion-hold-to-confirm-long", 2400) : cssMs("--motion-hold-to-confirm", 1100);
    started = performance.now();
    ui = { ...ui, phase: "holding" };
    btn.classList.add("hold-holding");
    setHoldLabel(btn, "Keep holding");
    const fill = btn.querySelector<HTMLElement>(".hold-fill");
    if (fill) fill.style.transition = "none";
    raf = requestAnimationFrame(tickHold);
  };

  const cancelHold = (): void => {
    const btn = holding;
    if (!btn) return;
    holding = null;
    cancelAnimationFrame(raf);
    ui = { ...ui, phase: "idle", hold: 0 };
    btn.classList.remove("hold-holding");
    const fill = btn.querySelector<HTMLElement>(".hold-fill");
    if (fill) {
      fill.style.transition = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "none" : "transform var(--motion-fast) var(--motion-ease-out)";
      fill.style.transform = "scaleX(0)";
    }
    const d = readData();
    if (d && d.kind === "draft") setHoldLabel(btn, d.verdict === "stop" ? "Submit proposal anyway" : "Submit proposal");
  };

  window.addEventListener("blur", cancelHold);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelHold(); });
  root.addEventListener("focusout", cancelHold);
  const holdButton = (ev: Event): HTMLElement | null => (ev.target as Element | null)?.closest<HTMLElement>("[data-action=hold]") ?? null;
  root.addEventListener("pointerdown", (ev) => {
    const btn = holdButton(ev);
    if (btn && (ev as PointerEvent).button === 0) beginHold(btn);
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
    root.addEventListener(type, (ev) => {
      if (holding && (holdButton(ev) === holding || type !== "pointerleave")) cancelHold();
    }, true);
  }
  root.addEventListener("contextmenu", (ev) => {
    if (holdButton(ev)) ev.preventDefault();
  });
  root.addEventListener("keydown", (ev) => {
    const btn = holdButton(ev);
    const k = (ev as KeyboardEvent).key;
    if (!btn || (k !== " " && k !== "Enter")) return;
    ev.preventDefault();
    if (!(ev as KeyboardEvent).repeat) beginHold(btn);
  });
  root.addEventListener("keyup", (ev) => {
    const k = (ev as KeyboardEvent).key;
    if (holding && (k === " " || k === "Enter")) cancelHold();
  });

  // ---- clock for the expiry line ----

  const tick = (): void => {
    const d = readData();
    if (!d || d.kind !== "draft") return;
    if (holding && Date.now() < d.expiresAt) return;
    if (holding) cancelHold();
    const e = draftExpiry(d, { now: Date.now() });
    const el = root.querySelector("[data-testid=c4-expiry]");
    if (e.over && ui.phase !== "done" && el && !el.classList.contains("expired")) render();
    else if (el && el.tagName === "SPAN" && !e.over) el.textContent = e.text;
  };
  timer = window.setInterval(tick, 1000);
  void timer;

  const refresh = () => {
    cancelHold();
    const id = identify();
    if (id !== activeId) {
      activeId = id;
      revision++;
      const stored = host().widgetState;
      ui = restoreUi(id && stored?.draftId === id ? stored.draftUi : undefined);
      if (ui.phase === "holding") ui = { ...DRAFT_IDLE };
    }
    render();
  };
  window.addEventListener("openai:set_globals", refresh);
  if (!(window as unknown as { openai?: Host }).openai) frame = connectFrame(refresh);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(report).observe(document.documentElement);
  refresh();
  void document.fonts?.ready.then(() => {
    fit();
    report();
  });
}

if (typeof document !== "undefined" && typeof CARD_KIND !== "undefined") boot();
