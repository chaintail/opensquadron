/**
 * S15 Activity, export and rent reclaim. Registered by folder; see src/app/registry.ts.
 *
 * The screen and its signing stack load on first visit, after the browser runtime they need. Until
 * then the page shows its own layout with stand-ins.
 */
import { lazy, Suspense } from "react";
import "./activity.css";
import { ActivitySkeleton } from "./Skeleton.tsx";

const ActivityScreen = lazy(() => import("./entry.ts").then((m) => ({ default: m.ActivityScreen })));

export const path = "/s/:multisig/activity";
export const title = "Activity";
export const nav = { order: 60 };
export const element = (
  <Suspense fallback={<ActivitySkeleton />}>
    <ActivityScreen />
  </Suspense>
);
