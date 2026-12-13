import { lazy } from "react";

const Assets = lazy(() => import("./Assets.tsx").then(m => ({ default: m.Assets })));

export const path = "/s/:multisig/assets";
export const title = "Assets";
export const nav = { order: 30 };
export const element = <Assets />;
