/**
 * Development server only: the whole app with the local data set edited into one S19 state, for the
 * browser check (positions.check.ts). Open /src/features/positions/check/index.html?state=<name>.
 * Not part of a build: vite builds from apps/web/index.html, which never imports this file.
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { WATCH_STORAGE_KEY } from "../../../app/identity.tsx";
import type { DataProvider } from "../../../data/api/index.ts";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { STATES, editData } from "./states.ts";
import type { StateName } from "./states.ts";

const q = new URLSearchParams(location.search);
const state = (q.get("state") ?? "default") as StateName;
if (!STATES.includes(state)) throw new Error(`Unknown state ${state}`);

const data = editData(createFixtureData(), state);
// `?close=refused|endpoints|error`: how the local close source stops after the hold.
const closeStop = q.get("close");
if (closeStop) (globalThis as { __s19Close?: string }).__s19Close = closeStop;
const base = createFixtureProvider(data);
const provider: DataProvider = {
  read(name, params, context) {
    if (name === "usePositions" && state === "loading") return new Promise(() => {});
    if (name === "usePositions" && state === "error") return Promise.reject(new Error("Jupiter Perps did not answer"));
    return base.read(name, params, context);
  },
};

try {
  if (state === "watch") localStorage.setItem(WATCH_STORAGE_KEY, data.snapshot.vaults[0]!.address);
  else localStorage.removeItem(WATCH_STORAGE_KEY);
} catch {
  // storage unavailable
}
history.replaceState(null, "", `/s/${data.snapshot.multisig}/positions${location.search}`);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App dataProvider={provider} />
  </StrictMode>,
);
