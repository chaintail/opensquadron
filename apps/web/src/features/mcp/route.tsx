/** S27 AI apps (MCP setup): registered by folder (src/app/registry.ts). */
import { lazy } from "react";
import { DraftArrival } from "./DraftArrival.tsx";

const AiApps = lazy(() => import("./AiApps.tsx").then(m => ({ default: m.AiApps })));

export const path = "/ai-apps";
export const title = "AI apps";
// After Settings (90), before Proof (900).
export const nav = { order: 95 };
export const element = <AiApps />;
export const routes = [{ path: "/s/:multisig/draft", title: "Review draft", element: <DraftArrival /> }];
