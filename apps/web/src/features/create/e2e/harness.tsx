/**
 * Mounts the whole app on the fixture provider at the create screen, for the screen checks and
 * captures. Development server only: the release build has one entry, index.html. The case of the
 * chain comes from `?chain=` (see dev/chain.ts).
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";

registerMobileWallet();
const search = window.location.search;
// The screen is reached by its own address; the page file only hosts the app.
window.history.replaceState(null, "", `/create${search}`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={createFixtureProvider(createFixtureData())} />);
