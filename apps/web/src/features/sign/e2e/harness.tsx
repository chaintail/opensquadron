import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureProvider } from "../../../data/fixture/index.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";

installSigningNetwork();
const at = new URLSearchParams(window.location.search).get("at");
if (!at?.startsWith("/s/")) throw new Error("Missing signing path");
history.replaceState(null, "", at);
createRoot(document.getElementById("root")!).render(<StrictMode><App dataProvider={createFixtureProvider()} /></StrictMode>);
