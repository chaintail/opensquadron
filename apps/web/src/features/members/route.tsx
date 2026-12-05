/**
 * S12 Members. Registered by folder: the shell finds this file and lists it in navigation.
 */
import "@opensquadron/ui-tokens/tokens.css";
import { Members } from "./Members.tsx";

export const path = "/s/:multisig/members";
export const title = "Squadron";
export const nav = { order: 70, label: "Members" };
export const element = <Members />;
