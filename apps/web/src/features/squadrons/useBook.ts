/** The book in localStorage, shared by every component and every open tab. */
import { useCallback, useSyncExternalStore } from "react";
import { BOOK_KEY, parseBook, serializeBook } from "./book.ts";
import type { Book } from "./book.ts";

const listeners = new Set<() => void>();
let cache: { raw: string | null; book: Book } | null = null;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(): Book {
  const raw = storage()?.getItem(BOOK_KEY) ?? null;
  if (!cache || cache.raw !== raw) cache = { raw, book: parseBook(raw) };
  return cache.book;
}

function write(next: Book): void {
  const raw = serializeBook(next);
  try {
    storage()?.setItem(BOOK_KEY, raw);
  } catch {
    // Storage unavailable (private mode): the change lasts for this page only.
  }
  cache = { raw, book: next };
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === BOOK_KEY || e.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The saved squadrons and a function that changes them. `change` receives the latest book. */
export function useBook(): { book: Book; change: (f: (b: Book) => Book) => void } {
  const book = useSyncExternalStore(subscribe, read, read);
  const change = useCallback((f: (b: Book) => Book) => write(f(read())), []);
  return { book, change };
}
