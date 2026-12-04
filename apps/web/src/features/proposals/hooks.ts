/**
 * Small React hooks for S09 and S10: who is reading, the clock, the window width class, and the
 * space the shell's phone tab bar takes at the bottom edge.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Address, ProposalView, SimulationCheck, UnixMs } from "@opensquadron/contracts";
import { useIdentity, useSettings } from "../../app/index.ts";
import { loadSignStack } from "../sign/stack.ts";
import { checkExecute, recheckIn } from "./executeCheck.ts";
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

/**
 * The execute check for an approved, unlocked proposal the read path left unchecked, run for the
 * connected wallet. Undefined while the first check runs and whenever the dock has no execute to
 * offer. An unconfirmed check (a chain Clock still short of the release, a failed read) runs again
 * on `recheckIn`'s schedule; it shows the last answer meanwhile, so Execute opens only on a
 * confirmed check.
 */
export function useExecuteCheck(p: ProposalView, executor: Address | null, wanted: boolean): SimulationCheck | undefined {
  const { pair } = useSettings();
  const ends = pair.ok ? pair.pair : null;
  const run = wanted && !p.executeCheck && executor !== null;
  const key = run ? `${p.multisig}|${p.index}|${p.status}|${p.statusAt}|${executor}|${ends?.join("|") ?? ""}` : "";
  const [state, setState] = useState<{ key: string; check: SimulationCheck } | null>(null);
  const [again, setAgain] = useState<{ key: string; done: number }>({ key: "", done: 0 });
  const done = again.key === key ? again.done : 0;
  useEffect(() => {
    if (!key || executor === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (check: SimulationCheck) => {
      if (!alive) return;
      setState({ key, check });
      const wait = recheckIn(check, done);
      if (wait !== null) timer = setTimeout(() => alive && setAgain({ key, done: done + 1 }), wait);
    };
    loadSignStack(ends)
      .then((stack) => {
        const multisig = stack.relocate?.from === p.multisig ? stack.relocate.to : p.multisig;
        return checkExecute(stack.engine, multisig, p.index, executor);
      })
      .then(settle, (e: unknown) => settle({ scope: "execute", verdict: "unconfirmed", error: e instanceof Error ? e.message : String(e), diffs: [] }));
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
    // Everything the check depends on is in `key`; `done` counts its rechecks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, done]);
  return state && state.key === key ? state.check : undefined;
}
