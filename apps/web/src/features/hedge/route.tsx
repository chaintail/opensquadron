/** S20 Hedge planner: registered by folder (src/app/registry.ts). */
import { HedgePlanner } from "./HedgePlanner.tsx";
import { W } from "./words.ts";

export const path = "/s/:multisig/hedge";
export const title = W.title;
export const nav = { order: 50 };
export const element = <HedgePlanner />;
