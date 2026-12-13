import { defaultSettings, parseStored, serialize, STORAGE_KEY } from "./settings.ts";
import type { Settings, SettingsEnv } from "./settings.ts";

export type SettingsSnapshot = { settings: Settings; temporary: boolean };
type SettingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Keep an unsaved choice in this tab. A storage event or a wallet's non-React
 * chain selector must not switch back to the last saved RPC after a quota error.
 */
export function createSettingsStore(open: () => SettingStorage, env: SettingsEnv) {
  let current: SettingsSnapshot | undefined;
  function read(): SettingsSnapshot {
    if (current?.temporary) return current;
    try {
      const stored = open().getItem(STORAGE_KEY);
      current = { settings: parseStored(stored, env), temporary: false };
    } catch {
      current = { settings: current?.settings ?? defaultSettings(env), temporary: true };
    }
    return current;
  }

  function save(next: Settings | null): SettingsSnapshot {
    let temporary = true;
    try {
      const store = open();
      const raw = next === null ? null : serialize(next);
      if (raw === null) store.removeItem(STORAGE_KEY);
      else store.setItem(STORAGE_KEY, raw);
      // Private browsing implementations can silently decline a write.
      temporary = store.getItem(STORAGE_KEY) !== raw;
    } catch {
      // The edit still applies to the current page. Do not log endpoint URLs.
    }
    current = { settings: next ?? defaultSettings(env), temporary };
    return current;
  }
  return { read, save };
}
