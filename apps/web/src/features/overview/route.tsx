/**
 * S05 Overview. Registered by folder: the shell finds this file and lists it in navigation.
 */
// The wording table's package reads the Buffer API while it loads; the data layer's shim goes first.
import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import "./overview.css";
import { lazy } from "react";

const Overview = lazy(() => import("./Overview.tsx").then(m => ({ default: m.Overview })));

export const path = "/s/:multisig";
export const title = "Overview";
export const nav = { order: 10 };
export const element = <Overview />;
