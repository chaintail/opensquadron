/** Keep an in-memory copy when a tab can read storage but cannot write (for example, quota). */
import { useSyncExternalStore } from "react";

interface Snapshot<T> { value: T; persistent: boolean }

function record<T>(key: string, parse: (raw: string | null) => T, serialize: (value: T) => string) {
  const listeners = new Set<() => void>();
  let snapshot: Snapshot<T> | undefined;
  let previous: string | null | undefined;
  const read = (): Snapshot<T> => {
    if (snapshot && !snapshot.persistent) return snapshot;
    let raw = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      return snapshot = { value: snapshot?.value ?? parse(null), persistent: false };
    }
    if (!snapshot || previous !== raw) {
      previous = raw;
      snapshot = { value: parse(raw), persistent: true };
    }
    return snapshot;
  };
  const change = (update: (value: T) => T) => {
    const value = update(read().value);
    const raw = serialize(value);
    try {
      window.localStorage.setItem(key, raw);
      previous = raw;
      snapshot = { value, persistent: true };
    } catch {
      snapshot = { value, persistent: false };
    }
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) listener();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  };
  return { read, change, subscribe };
}

export function localRecord<T>(parse: (raw: string | null) => T, serialize: (value: T) => string) {
  const records = new Map<string, ReturnType<typeof record<T>>>();
  return function useLocalRecord(key: string) {
    let current = records.get(key);
    if (!current) {
      current = record(key, parse, serialize);
      records.set(key, current);
    }
    const snapshot = useSyncExternalStore(current.subscribe, current.read, current.read);
    return { ...snapshot, change: current.change };
  };
}
