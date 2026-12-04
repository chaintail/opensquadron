/** S07 Send SOL and SPL. Reached from Assets and Overview; a pushed screen, so it has no navigation entry. */
import "./runtime.ts";
import { SendScreen } from "./SendScreen.tsx";

export const path = "/s/:multisig/send";
export const title = "Send";
export const element = <SendScreen />;
