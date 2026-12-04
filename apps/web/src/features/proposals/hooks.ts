/**
 * Small React hooks for S09 and S10: who is reading, the clock, the window width class, and the
 * space the shell's phone tab bar takes at the bottom edge.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import type { UnixMs } from "@opensquadron/contracts";
import { useIdentity } from "../../app/index.ts";
import type { Viewer } from "./model.ts";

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
    if (wait <= 0) return;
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
