import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import { lazy, Suspense } from "react";

const Apps = lazy(() => import("./Apps.tsx"));
export const path = "/s/:multisig/apps";
export const title = "Apps";
export const nav = { order: 42 };
export const element = (
  <Suspense fallback={<div className="os-card os-t-body" role="status">Opening Apps…</div>}>
    <Apps />
  </Suspense>
);
