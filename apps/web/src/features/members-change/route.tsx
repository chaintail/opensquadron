/**
 * S12 changes. Registered by folder: the shell finds this file. The screen is opened from Members
 * ("Propose change"); it has no entry of its own in navigation.
 */
import "@opensquadron/ui-tokens/tokens.css";
import { lazy } from "react";

const Change = lazy(() => import("./Change.tsx").then(m => ({ default: m.Change })));

export const path = "/s/:multisig/members/change";
export const title = "Propose change";
export const element = <Change />;
