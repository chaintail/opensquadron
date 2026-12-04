/**
 * Settings store: one copy per browser, kept in localStorage and shared across open tabs.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { applyPatch, defaultSettings, endpointPair, parseStored, readEndpoint, serialize, STORAGE_KEY } from "./settings.ts";
import type { PairResult, Settings, SettingsEnv, SettingsError, SettingsPatch } from "./settings.ts";

export const SETTINGS_ENV: SettingsEnv = { serverUrl: import.meta.env.VITE_SERVER_URL ?? "" };

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Settings as stored now; for code that runs before React, such as wallet registration. */
export function loadSettings(): Settings {
  return parseStored(storage()?.getItem(STORAGE_KEY) ?? null, SETTINGS_ENV);
}

export interface SettingsApi {
  settings: Settings;
  /** The two endpoints the signing path compares. */
  pair: PairResult;
  /** The endpoint for read-path calls. */
  readEndpoint: string;
  update(patch: SettingsPatch): { ok: true } | { ok: false; error: SettingsError };
  reset(): void;
}

const SettingsContext = createContext<SettingsApi | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(loadSettings);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) setSettings(loadSettings());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback<SettingsApi["update"]>((patch) => {
    const result = applyPatch(loadSettings(), patch);
    if (!result.ok) return result;
    storage()?.setItem(STORAGE_KEY, serialize(result.settings));
    setSettings(result.settings);
    return { ok: true };
  }, []);

  const reset = useCallback(() => {
    storage()?.removeItem(STORAGE_KEY);
    setSettings(defaultSettings(SETTINGS_ENV));
  }, []);

  const value = useMemo<SettingsApi>(
    () => ({ settings, pair: endpointPair(settings), readEndpoint: readEndpoint(settings), update, reset }),
    [settings, update, reset],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsApi {
  const api = useContext(SettingsContext);
  if (!api) throw new Error("useSettings needs the app shell");
  return api;
}
