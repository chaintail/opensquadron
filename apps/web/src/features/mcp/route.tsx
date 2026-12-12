/** S27 AI apps (MCP setup): registered by folder (src/app/registry.ts). */
import { AiApps } from "./AiApps.tsx";
import { DraftArrival } from "./DraftArrival.tsx";

export const path = "/ai-apps";
export const title = "AI apps";
// After Settings (90), before Proof (900).
export const nav = { order: 95 };
export const element = <AiApps />;
export const routes = [{ path: "/s/:multisig/draft", title: "Review draft", element: <DraftArrival /> }];
