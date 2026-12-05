import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { registerMobileWallet } from "./wallet.tsx";

registerMobileWallet();

// Vite removes this import and its entire data graph from release builds.
const dataProvider = import.meta.env.DEV
  ? (await import("./devProvider.ts")).createDevProvider()
  : undefined;
const agentRuns = import.meta.env.DEV
  ? (await import("./devAgentRuns.ts")).createDevAgentRuns()
  : undefined;

export function mount(): void {
  const root = document.getElementById("root");
  if (!root) throw new Error("index.html has no #root element");
  createRoot(root).render(<StrictMode><App dataProvider={dataProvider} agentRuns={agentRuns} /></StrictMode>);
}
