/** Notification choices in localStorage, shared by the screens that show them. */
import { useCallback, useSyncExternalStore } from "react";
import { parsePrefs, PREFS_KEY, serializePrefs } from "./store.ts";
import type { Prefs } from "./store.ts";

const listeners = new Set<() => void>();
let cache: { raw: string | null; prefs: Prefs } | null = null;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(): Prefs {
  const raw = storage()?.getItem(PREFS_KEY) ?? null;
  if (!cache || cache.raw !== raw) cache = { raw, prefs: parsePrefs(raw) };
  return cache.prefs;
}

/** True when this device has saved choices from an earlier visit. */
export function hasSavedPrefs(): boolean {
  return (storage()?.getItem(PREFS_KEY) ?? null) !== null;
}

function write(next: Prefs): void {
  const raw = serializePrefs(next);
  try {
    storage()?.setItem(PREFS_KEY, raw);
  } catch {
    // Storage unavailable (private mode): the change lasts for this page only.
  }
  cache = { raw, prefs: next };
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === PREFS_KEY || e.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePrefs(): { prefs: Prefs; change: (f: (p: Prefs) => Prefs) => void } {
  const prefs = useSyncExternalStore(subscribe, read, read);
  const change = useCallback((f: (p: Prefs) => Prefs) => write(f(read())), []);
  return { prefs, change };
}
