/**
 * S12 Members. Registered by folder: the shell finds this file and lists it in navigation.
 */
import "@opensquadron/ui-tokens/tokens.css";
import { lazy } from "react";

const Members = lazy(() => import("./Members.tsx").then(m => ({ default: m.Members })));

export const path = "/s/:multisig/members";
export const title = "Members";
export const nav = { order: 70, label: "Members" };
export const element = <Members />;
