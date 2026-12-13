import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { UnixMs } from "@opensquadron/contracts";
import { loadTolerance, saveTolerance } from "./tolerance.ts";

// ---- the tolerance this device holds ----

const listeners = new Set<() => void>();
const store = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};
const memory = new Map<string, string>();
const fallback = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v) };

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener("storage", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", fn);
  };
}

export function useTolerance(multisig: string): [number, (bps: number) => void] {
  const bps = useSyncExternalStore(subscribe, () => loadTolerance(store() ?? fallback, multisig), () => loadTolerance(fallback, multisig));
  const set = useCallback(
    (next: number) => {
      saveTolerance(store() ?? fallback, multisig, next);
      for (const l of listeners) l();
    },
    [multisig],
  );
  return [bps, set];
}

// ---- a clock for ages ----

export function useClock(everyMs = 15_000): UnixMs {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

