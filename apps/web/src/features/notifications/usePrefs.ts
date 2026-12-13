import { useIdentity, useSettings } from "../../app/index.ts";
import { localRecord } from "../connect/bridge/localRecord.ts";
import { LEGACY_PREFS_KEY, migrateEvents, parsePrefs, prefsKey, serializePrefs } from "./store.ts";

const useStoredPreferences = localRecord((raw) => {
  if (raw !== null) return parsePrefs(raw);
  try {
    return migrateEvents(window.localStorage.getItem(LEGACY_PREFS_KEY));
  } catch {
    return parsePrefs(null);
  }
}, serializePrefs);

export function usePrefs() {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const scope = prefsKey(settings.network, settings.serverUrl, identity.mode, identity.mode === "none" ? undefined : identity.key);
  const { value: prefs, change, persistent } = useStoredPreferences(scope);
  return { prefs, change, scope, persistent };
}
