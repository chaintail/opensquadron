/** Reach spending limits from Members or the squadron navigation. */
import "@opensquadron/ui-tokens/tokens.css";
import { Limits } from "./Limits.tsx";

export const path = "/s/:multisig/limits";
export const title = "Spending limits";
export const nav = { order: 72 };
export const element = <Limits />;
