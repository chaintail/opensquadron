/**
 * S13 Health. Registered by folder: the shell finds this file and lists it in navigation.
 */
// The wording table's package reads the Buffer API while it loads; the data layer's shim goes first.
import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import { Health } from "./Health.tsx";

export const path = "/s/:multisig/health";
export const title = "Health";
export const nav = { order: 75 };
export const element = <Health />;
