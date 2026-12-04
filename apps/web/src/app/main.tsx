import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./shell.css";
import { App } from "./App.tsx";
import { registerMobileWallet } from "./wallet.tsx";
import type { DataProvider } from "../data/api/index.ts";

registerMobileWallet();

// Development builds read the local data set; release builds get their provider from the live data layer.
const dataProvider: DataProvider | undefined = import.meta.env.DEV
  ? (await import("./devProvider.ts")).createDevProvider()
  : undefined;

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <App dataProvider={dataProvider} />
  </StrictMode>,
);
