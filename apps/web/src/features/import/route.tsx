/** S14 Import transaction. Reached from the navigation of a squadron; no proposal exists until it is created. */
import "./runtime.ts";
import { ImportScreen } from "./ImportScreen.tsx";

export const path = "/s/:multisig/import";
export const title = "Import transaction";
export const nav = { order: 60, label: "Import" };
export const element = <ImportScreen />;
