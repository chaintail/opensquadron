import "../../data/live/runtime.ts";
import { lazy } from "react";

const SwapScreen = lazy(() => import("./SwapScreen.tsx").then(m => ({ default: m.SwapScreen })));

export const path = "/s/:multisig/swap";
export const title = "Swap";
export const element = <SwapScreen />;
