/**
 * S09 proposals and S10 proposal detail. Registered by folder; see src/app/registry.ts.
 */
import "./runtime.ts";
import { lazy } from "react";

const ProposalsScreen = lazy(() => import("./Proposals.tsx").then(m => ({ default: m.ProposalsScreen })));

export const path = "/s/:multisig/proposals";
export const title = "Proposals";
export const nav = { order: 30 };
export const element = <ProposalsScreen />;
export const routes = [{ path: "/s/:multisig/proposals/:index", title: "Proposal", element: <ProposalsScreen /> }];
