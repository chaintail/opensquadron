/**
 * S21 Risk. Registered by folder: the shell finds this file and lists it in navigation.
 * Order 35 puts it after Assets and Proposals, so the phone tab bar reads Overview, Assets, Proposals, Risk.
 */
import "@opensquadron/ui-tokens/tokens.css";
import "./risk.css";
import { lazy } from "react";
import { W } from "./words.ts";

const Risk = lazy(() => import("./Risk.tsx").then(m => ({ default: m.Risk })));

export const path = "/s/:multisig/risk";
export const title = W.title;
export const nav = { order: 35 };
export const element = <Risk />;
