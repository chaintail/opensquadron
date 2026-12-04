/**
 * Pushed screens on phones: a detail opened over a list (a proposal over the queue, Send over
 * Assets). Below layout.desktopMin the shell replaces its app bar with a back bar and hides the tab
 * bar while a screen asks for it; at desktop width nothing changes and the screen keeps its columns.
 *
 *   const shown = usePushedScreen(index ? { title: `#${index}`, mono: true, back: listHref, backLabel: "Proposals" } : null);
 *   // `shown` is true while the shell draws the back bar, so the screen leaves out its own.
 *
 * Motion: entering a pushed screen fades in first, then slides 12 px from the trailing side over
 * motion.sheetMs; the back button reverses it over motion.exitMs. Browser history gestures and
 * reduced motion get no slide (reduced motion keeps the fade). Done with view transitions, so no
 * ancestor of the page is transformed and fixed docks stay where they are.
 */
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { tokens } from "@opensquadron/ui-tokens";
import { navigate } from "./router.tsx";
import { BackGlyph } from "./glyphs.tsx";

export interface PushedScreen {
  /** Shown in the back bar: the proposal index "#3", or a short screen name. */
  title: string;
  /** Set the title in the monospace role (indexes, keys). */
  mono?: boolean;
  /** Where back goes: the list this screen was opened from. */
  back: string;
  /** Name of that list, for the back button's accessible name: "Back to Proposals". */
  backLabel: string;
  /** Optional content at the trailing end of the back bar, such as the approvals glyph. Memoize it:
   *  a new element on every render re-sends the request. */
  trailing?: ReactNode;
}

interface PushedApi {
  show(token: object, screen: PushedScreen): void;
  hide(token: object): void;
}

const PushedContext = createContext<PushedApi | null>(null);

const DESKTOP = `(width >= ${tokens.layout.desktopMin}px)`;

function subscribeDesktop(onChange: () => void): () => void {
  const m = window.matchMedia(DESKTOP);
  m.addEventListener("change", onChange);
  return () => m.removeEventListener("change", onChange);
}

/** True at the rail layout's width (layout.desktopMin and wider). */
export function useDesktop(): boolean {
  return useSyncExternalStore(subscribeDesktop, () => window.matchMedia(DESKTOP).matches, () => true);
}

/**
 * Asks the shell for the pushed-screen mode while the calling screen is mounted. Pass null when the
 * screen is not pushed (for example a list that shows its detail beside it). Returns true while the
 * shell shows the back bar, which is only below layout.desktopMin.
 */
export function usePushedScreen(screen: PushedScreen | null): boolean {
  const api = useContext(PushedContext);
  const desktop = useDesktop();
  const token = useRef({}).current;
  const { title, mono, back, backLabel, trailing } = screen ?? {};
  useLayoutEffect(() => {
    if (!api || title === undefined || back === undefined || backLabel === undefined) return;
    api.show(token, { title, back, backLabel, ...(mono === undefined ? {} : { mono }), ...(trailing === undefined ? {} : { trailing }) });
    return () => api.hide(token);
  }, [api, token, title, mono, back, backLabel, trailing]);
  return api !== null && screen !== null && !desktop;
}

type ViewTransitionDoc = Document & { startViewTransition?: (update: () => void | Promise<void>) => { finished: Promise<void> } };

function transition(kind: "push" | "pop", update: () => void | Promise<void>): void {
  const doc = document as ViewTransitionDoc;
  if (typeof doc.startViewTransition !== "function") {
    void update();
    return;
  }
  const root = document.documentElement;
  root.dataset.osNav = kind;
  const t = doc.startViewTransition.call(doc, update);
  void t.finished.finally(() => {
    if (root.dataset.osNav === kind) delete root.dataset.osNav;
  });
}

/** Goes back to the list: one history step when the list is the entry before, otherwise a replace. */
function goBack(to: string): void {
  const prev = (window.history.state as { osPrev?: unknown } | null)?.osPrev;
  transition("pop", () => {
    if (prev !== to) {
      flushSync(() => navigate(to, { replace: true }));
      return;
    }
    return new Promise<void>((done) => {
      const finish = () => {
        window.removeEventListener("popstate", finish);
        // The router re-renders from the popstate listener; let that commit before the new snapshot.
        window.setTimeout(done, 0);
      };
      window.addEventListener("popstate", finish);
      window.history.back();
    });
  });
}

/** Holds the pushed-screen request; the shell reads `pushed` and renders the back bar. */
export function usePushedState(): { api: PushedApi; pushed: PushedScreen | null } {
  const [entry, setEntry] = useState<{ token: object; screen: PushedScreen } | null>(null);
  const show = useCallback((token: object, screen: PushedScreen) => setEntry({ token, screen }), []);
  const hide = useCallback((token: object) => setEntry((e) => (e?.token === token ? null : e)), []);
  const api = useMemo(() => ({ show, hide }), [show, hide]);
  return { api, pushed: entry?.screen ?? null };
}

export function PushedProvider({ api, children }: { api: PushedApi; children: ReactNode }) {
  return <PushedContext.Provider value={api}>{children}</PushedContext.Provider>;
}

/**
 * Slides the page in when the pushed mode starts after a navigation (never on the first render).
 * The screen asks for the mode from a layout effect, so the mode turns on in a second commit before
 * the first paint of the new page; the comparison is with the last page painted without it.
 */
export function usePushArrival(active: boolean, pathname: string): void {
  const settled = useRef<string | null>(null);
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    const turnedOn = active && !wasActive.current;
    wasActive.current = active;
    if (!active) {
      // Recorded on the next frame: a commit that turns the mode on before that frame still sees
      // the page the person was looking at.
      const frame = window.requestAnimationFrame(() => {
        settled.current = pathname;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (turnedOn && settled.current !== null && settled.current !== pathname && document.documentElement.dataset.osNav !== "pop") {
      transition("push", () => undefined);
    }
    return undefined;
  }, [active, pathname]);
}

export function BackBar({ screen }: { screen: PushedScreen }) {
  return (
    <>
      <button
        type="button"
        onClick={() => goBack(screen.back)}
        aria-label={`Back to ${screen.backLabel}`}
        className="os-press os-target -ms-3 inline-flex shrink-0 items-center justify-center rounded-md text-text-primary"
      >
        <BackGlyph className="h-6 w-6" />
      </button>
      <span className={`min-w-0 truncate ${screen.mono ? "os-t-mono" : "os-t-label"} text-text-primary`} data-testid="back-title">
        {screen.title}
      </span>
      <span className="flex-1" />
      {screen.trailing ?? null}
    </>
  );
}
