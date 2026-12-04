/**
 * Browser test entry: the whole app with an edited copy of the fixture data set, chosen by the
 * `scenario` search parameter, opened at the app path in `at`. Served only by the Vite dev server
 * for the Playwright spec; it is not part of a build.
 */
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureProvider } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { edit } from "./data.ts";
import type { Scenario } from "./data.ts";

const never = new Promise<never>(() => undefined);
const refused = () => Promise.reject(new Error("Both endpoints refused the read"));

function provider(scenario: Scenario): DataProvider {
  const inner = createFixtureProvider(edit(scenario));
  if (scenario === "loading") return { read: (name, params, ctx) => (name === "useIntel" ? never : inner.read(name, params, ctx)) };
  if (scenario === "error") return { read: (name, params, ctx) => (name === "useIntel" ? refused() : inner.read(name, params, ctx)) };
  if (scenario === "stale") {
    // The first read is served; once the page sets `intelDown` every later read is refused.
    return { read: (name, params, ctx) => (name === "useIntel" && (window as unknown as { intelDown?: boolean }).intelDown ? refused() : inner.read(name, params, ctx)) };
  }
  if (scenario === "slow") {
    return { read: async (name, params, ctx) => (name === "useIntel" ? (await new Promise((r) => setTimeout(r, 1500)), inner.read(name, params, ctx)) : inner.read(name, params, ctx)) };
  }
  return inner;
}

const q = new URLSearchParams(window.location.search);
const scenario = (q.get("scenario") ?? "default") as Scenario;
window.history.replaceState(null, "", q.get("at") ?? "/");
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App dataProvider={provider(scenario)} />
  </StrictMode>,
);
