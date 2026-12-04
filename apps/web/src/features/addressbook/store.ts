/**
 * The address book on this device: one list in local storage, shared by every tab and by Send.
 * `useAddressBook` follows it. A list that cannot be read is reported, never overwritten.
 */
import { useCallback, useSyncExternalStore } from "react";
import { ADDRESS_BOOK_KEY, parseBook, serializeBook } from "./book.ts";
import type { Entry } from "./book.ts";

export type Book = { state: "ready"; entries: Entry[] } | { state: "unreadable" } | { state: "blocked" };

type Mem = Pick<Storage, "getItem" | "setItem">;
const BLOCKED: Book = { state: "blocked" };

function storage(): Mem | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
let cache: { raw: string | null; book: Book } | null = null;

function readNow(): Book {
  const mem = storage();
  if (!mem) return BLOCKED;
  let raw: string | null;
  try {
    raw = mem.getItem(ADDRESS_BOOK_KEY);
  } catch {
    return BLOCKED;
  }
  if (cache && cache.raw === raw && cache.book.state !== "blocked") return cache.book;
  const entries = parseBook(raw);
  const book: Book = entries === null ? { state: "unreadable" } : { state: "ready", entries };
  cache = { raw, book };
  return book;
}

function emit() {
  cache = null;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === ADDRESS_BOOK_KEY) emit();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Saves the list. False when the device refuses to keep it. */
export function saveBook(entries: readonly Entry[]): boolean {
  const mem = storage();
  if (!mem) return false;
  try {
    mem.setItem(ADDRESS_BOOK_KEY, serializeBook(entries));
  } catch {
    return false;
  }
  emit();
  return true;
}

/** Reads the list again, for a retry after it could not be read. */
export function rereadBook(): void {
  emit();
}

export function useAddressBook(): { book: Book; save: (entries: readonly Entry[]) => boolean; reread: () => void } {
  const book = useSyncExternalStore(subscribe, readNow, () => BLOCKED);
  const save = useCallback((entries: readonly Entry[]) => saveBook(entries), []);
  return { book, save, reread: rereadBook };
}
