/**
 * Small React hooks for S09 and S10: who is reading, the clock, the window width class, and the
 * space the shell's phone tab bar takes at the bottom edge.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Address, ProposalView, SimulationCheck, UnixMs } from "@opensquadron/contracts";
import { useIdentity, useSettings } from "../../app/index.ts";
import { loadSignStack } from "../sign/stack.ts";
import { checkExecute, watchExecuteCheck } from "./executeCheck.ts";
import type { CheckPage } from "./executeCheck.ts";
import type { Viewer } from "./model.ts";

/** A retry can temporarily unmount the focused button. Don't take focus back
 * if the reader has already moved to search, another proposal or the shell. */
export function useReadRetry(waiting: boolean) {
  const origin = useRef<Element | null>(null);
  const region = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (waiting || !origin.current) return;
    const previous = origin.current;
    origin.current = null;
    const root = region.current;
    if (!root || previous.isConnected || document.activeElement !== document.body) return;
    const target = root.querySelector<HTMLElement>('[role="alert"] button, a.os-strip');
    (target ?? root).focus({ preventScroll: true });
  });
  return {
    root: (node: HTMLElement | null) => { region.current = node; },
    remember: () => { origin.current = document.activeElement; },
  };
}

export function useViewer(): Viewer & { walletName: string | null } {
  const { identity } = useIdentity();
  if (identity.mode === "wallet") return { key: identity.key, canSign: true, walletName: identity.walletName };
  if (identity.mode === "watch") return { key: identity.key, canSign: false, walletName: null };
  return { key: null, canSign: false, walletName: null };
}

/**
 * The current time, re-read every `everyMs` and once at `alsoAt` (an unlock moment), so ages and
 * the dock follow the clock without a timer per row.
 */
export function useNow(everyMs = 30_000, alsoAt?: UnixMs): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  useEffect(() => {
    if (alsoAt === undefined) return;
    const wait = alsoAt - Date.now();
    if (wait <= 0 || wait > 2_147_483_000) return;
    const t = setTimeout(() => setNow(Date.now()), wait + 50);
    return () => clearTimeout(t);
  }, [alsoAt]);
  return now;
}

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", notify);
      return () => m.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/**
 * Height of the shell's phone tab bar, so the S10 dock sits on top of it rather than under it.
 * The shell keeps the tab bar on pushed screens today; when it hides it there, this reads 0.
 */
export function useTabbarLift(): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>("main ~ nav");
    if (!bar) return;
    const read = () => setLift(bar.getBoundingClientRect().height);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  return lift;
}

/** The browser page for the execute check: hidden or not, and its visible and online wakes. */
const browserPage: CheckPage = {
  hidden: () => document.visibilityState === "hidden",
  listen(wake) {
    const visible = () => {
      if (document.visibilityState !== "hidden") wake();
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", wake);
    };
  },
};

/**
 * The execute check for an approved, unlocked proposal the read path left unchecked, run for the
 * connected wallet. Undefined while the first check runs and whenever the dock has no execute to
 * offer. An unconfirmed check (a chain Clock still short of the release, a failed read) runs again
 * on `recheckIn`'s schedule for as long as the dock is open, and at once when the page is visible or
 * online again; it shows the last answer meanwhile, so Execute opens only on a confirmed check. A
 * new endpoint pair is a new key, so it checks at once.
 */
export function useExecuteCheck(p: ProposalView, executor: Address | null, wanted: boolean, checkedAt: number): SimulationCheck | undefined {
  const { pair } = useSettings();
  const ends = pair.ok ? pair.pair : null;
  const run = wanted && !p.executeCheck && executor !== null;
  const key = run ? `${p.multisig}|${p.index}|${p.status}|${p.statusAt}|${p.executableAt}|${checkedAt}|${executor}|${ends?.join("|") ?? ""}` : "";
  const [state, setState] = useState<{ key: string; check: SimulationCheck } | null>(null);
  useEffect(() => {
    if (!key || executor === null) return;
    return watchExecuteCheck(
      () =>
        loadSignStack(ends).then((stack) => {
          const multisig = stack.relocate?.from === p.multisig ? stack.relocate.to : p.multisig;
          return checkExecute(stack.engine, multisig, p.index, executor);
        }),
      (check) => setState({ key, check }),
      browserPage,
    );
    // Everything the check depends on is in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state && state.key === key ? state.check : undefined;
}
