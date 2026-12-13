/**
 * S23 Policy. Registered by folder: the shell finds this file and lists it in navigation.
 */
// The wording table's package reads the Buffer API while it loads; the data layer's shim goes first.
import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import "./policy.css";
import { lazy } from "react";

const Policy = lazy(() => import("./Policy.tsx").then(m => ({ default: m.Policy })));

export const path = "/s/:multisig/policy";
export const title = "Policy";
export const nav = { order: 60 };
export const element = <Policy />;
