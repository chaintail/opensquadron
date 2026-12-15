import "../../data/live/runtime.ts";
import { lazy } from "react";

const Preview = lazy(() => import("./Preview.tsx"));
export const title = "Treasury agent";
export const path = "/agent";
export const element = <Preview />;
