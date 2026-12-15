import "../../data/live/runtime.ts";
import { lazy } from "react";
const Intelligence = lazy(() => import("./Intelligence.tsx"));
export const title = "Intelligence";
export const path = "/intelligence";
export const element = <Intelligence />;
