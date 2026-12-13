/** Reach spending limits from Members or the squadron navigation. */
import "@opensquadron/ui-tokens/tokens.css";
import { lazy } from "react";

const Limits = lazy(() => import("./Limits.tsx").then(m => ({ default: m.Limits })));

export const path = "/s/:multisig/limits";
export const title = "Spending limits";
export const nav = { order: 72 };
export const element = <Limits />;
