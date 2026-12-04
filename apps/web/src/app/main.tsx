import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./shell.css";
import { App } from "./App.tsx";
import { registerMobileWallet } from "./wallet.tsx";

registerMobileWallet();

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
