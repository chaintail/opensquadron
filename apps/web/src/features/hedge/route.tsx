/** S20 Hedge planner: registered by folder (src/app/registry.ts). */
import { lazy } from "react";
import { W } from "./words.ts";

const HedgePlanner = lazy(() => import("./HedgePlanner.tsx").then(m => ({ default: m.HedgePlanner })));

export const path = "/s/:multisig/hedge";
export const title = W.title;
export const nav = { order: 50 };
export const element = <HedgePlanner />;
