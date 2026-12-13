import { lazy } from "react";

const Notifications = lazy(() => import("./Notifications.tsx").then(m => ({ default: m.Notifications })));

export const path = "/notifications";
export const title = "Notifications";
export const nav = { order: 85 };
export const element = <Notifications />;
