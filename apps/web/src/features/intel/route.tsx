/**
 * S18 Intelligence detail. Reached from the "All checks" link of the intelligence panel on S10; a
 * pushed screen, so it has no navigation entry.
 */
import "./runtime.ts";
import { lazy } from "react";

const ChecksScreen = lazy(() => import("./Checks.tsx").then(m => ({ default: m.ChecksScreen })));

export const path = "/s/:multisig/proposals/:index/checks";
export const title = "Checks";
export const element = <ChecksScreen />;
