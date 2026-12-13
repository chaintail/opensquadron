/** S14 Import transaction. Reached from the navigation of a squadron; no proposal exists until it is created. */
import { lazy } from "react";

const ImportScreen = lazy(() => import("./ImportScreen.tsx").then(m => ({ default: m.ImportScreen })));

export const path = "/s/:multisig/import";
export const title = "Import transaction";
export const nav = { order: 60, label: "Import" };
export const element = <ImportScreen />;
