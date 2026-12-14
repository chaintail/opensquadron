/**
 * Settings store: one copy per browser, kept in localStorage and shared across open tabs.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { applyPatch, endpointPair, readEndpoint, STORAGE_KEY } from "./settings.ts";
import { createSettingsStore } from "./settingsStore.ts";
import type { PairResult, Settings, SettingsEnv, SettingsError, SettingsPatch } from "./settings.ts";

export const SETTINGS_ENV: SettingsEnv = { serverUrl: import.meta.env.VITE_SERVER_URL ?? "" };

const store = createSettingsStore(() => window.localStorage, SETTINGS_ENV);

/** Settings as stored now; for code that runs before React, such as wallet registration. */
export function loadSettings(): Settings {
  return store.read().settings;
}

export interface SettingsApi {
  settings: Settings;
  /** Connection-only settings slice; reference-stable across theme and explorer changes. */
  connection: Settings;
  /** Browser storage is blocked or full. Settings remain active in this tab. */
  temporary: boolean;
  /** The two endpoints the signing path compares. */
  pair: PairResult;
  /** The endpoint for read-path calls. */
  readEndpoint: string;
  update(patch: SettingsPatch): { ok: true } | { ok: false; error: SettingsError };
  reset(): void;
}

const SettingsContext = createContext<SettingsApi | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [{ settings, temporary }, setSnapshot] = useState(store.read);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) setSnapshot(store.read());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback<SettingsApi["update"]>((patch) => {
    const result = applyPatch(loadSettings(), patch);
    if (!result.ok) return result;
    setSnapshot(store.save(result.settings));
    return { ok: true };
  }, []);

  const reset = useCallback(() => {
    setSnapshot(store.save(null));
  }, []);

  const connection = useMemo<Settings>(
    () => ({
      version: 1,
      network: settings.network,
      serverUrl: settings.serverUrl,
      rpcPrimary: settings.rpcPrimary,
      rpcSecondary: settings.rpcSecondary,
      explorer: "solscan",
    }),
    [settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary],
  );
  const pair = useMemo(() => endpointPair(connection), [connection]);
  const endpoint = useMemo(() => readEndpoint(connection), [connection]);

  const value = useMemo<SettingsApi>(
    () => ({ settings, connection, temporary, pair, readEndpoint: endpoint, update, reset }),
    [settings, connection, temporary, pair, endpoint, update, reset],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsApi {
  const api = useContext(SettingsContext);
  if (!api) throw new Error("useSettings needs the app shell");
  return api;
}
