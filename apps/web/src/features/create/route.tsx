/** S04 Create squadron. Reached from the add-squadron sheet of S03; a pushed screen, so it has no navigation entry. */
import { lazy } from "react";

const CreateScreen = lazy(() => import("./CreateScreen.tsx").then(m => ({ default: m.CreateScreen })));

export const path = "/create";
export const title = "Create squadron";
export const element = <CreateScreen />;
