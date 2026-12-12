/** A reactive view of this browser's book for one network and identity. */
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useIdentity, useSettings } from "../../app/index.ts";
import { ADDRESS_BOOK_KEY, scopedKey, serializeBook, storedEntries } from "./book.ts";
import type { Entry } from "./book.ts";

export type Book =
  | { state: "ready"; entries: Entry[]; raw: string | null }
  | { state: "unreadable"; raw: string }
  | { state: "blocked" };
export type SaveResult = "saved" | "conflict" | "blocked";

const listeners = new Set<() => void>();
function reread() {
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  window.addEventListener("storage", notify);
  window.addEventListener("pageshow", notify);
  return () => {
    listeners.delete(notify);
    window.removeEventListener("storage", notify);
    window.removeEventListener("pageshow", notify);
  };
}

/** A primitive snapshot also handles storage being cleared, disabled or replaced while editing. */
function useRaw(scope: string) {
  const read = useCallback(() => {
    try {
      return window.localStorage.getItem(scope);
    } catch {
      return undefined;
    }
  }, [scope]);
  return useSyncExternalStore(subscribe, read, () => undefined);
}

/** Only the address book screen offers a preview of the old unscoped list. */
export function useEarlierBook() {
  return useRaw(ADDRESS_BOOK_KEY);
}

export function useAddressBook() {
  const { settings } = useSettings();
  const { identity } = useIdentity();
  const scope = scopedKey(settings.network, identity);
  const raw = useRaw(scope);
  const token = useMemo(() => ({ scope }), [scope]);
  const active = useRef<typeof token | null>(token);
  useLayoutEffect(() => {
    active.current = token;
    return () => { active.current = null; };
  }, [token]);

  const book = useMemo<Book>(() => {
    if (raw === undefined) return { state: "blocked" };
    const entries = storedEntries(raw);
    return entries === null ? { state: "unreadable", raw: raw! } : { state: "ready", entries, raw };
  }, [raw, scope]);

  /** Tabs that support Web Locks serialize compare-and-write. Other browsers still reject a stale edit. */
  const save = useCallback(async (entries: readonly Entry[]): Promise<SaveResult> => {
    if (book.state !== "ready") return "blocked";
    const serialized = serializeBook(entries);
    if (!storedEntries(serialized)) return "blocked";
    const write = (): SaveResult => {
      if (active.current !== token || localStorage.getItem(scope) !== book.raw) return "conflict";
      localStorage.setItem(scope, serialized);
      return localStorage.getItem(scope) === serialized ? "saved" : "conflict";
    };
    try {
      return navigator.locks ? await navigator.locks.request(scope, write) : write();
    } catch {
      return "blocked";
    } finally {
      reread();
    }
  }, [book, scope, token]);

  return { scope, identity, network: settings.network, book, save, reread };
}
