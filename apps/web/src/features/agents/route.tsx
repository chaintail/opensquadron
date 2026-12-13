import "../../data/live/runtime.ts";
import "@opensquadron/ui-tokens/tokens.css";
import { lazy } from "react";
import { isAddress, useParams } from "../../app/index.ts";

const Screen = lazy(() => import("./AgentScreen.tsx"));
export type View = "home" | "runs" | "run" | "briefings" | "briefing";
const heading = { home: "Agents", runs: "Runs", run: "Run details", briefings: "Briefings", briefing: "Briefing" };

function Agents({ view }: { view: View }) {
  const { multisig = "", runId = "", briefingId = "" } = useParams();
  if (!isAddress(multisig)) return <p role="alert">Open a valid squadron to view its agent.</p>;
  return <Screen key={multisig} heading={heading} view={view} multisig={multisig} id={view === "run" ? runId : briefingId} />;
}

export const path = "/s/:multisig/agents";
export const title = "Agents";
export const nav = { order: 61 };
export const element = <Agents view="home" />;
export const routes = [
  { path: path + "/runs", title: heading.runs, element: <Agents view="runs" /> },
  { path: path + "/runs/:runId", title: heading.run, element: <Agents view="run" /> },
  { path: path + "/briefings", title: heading.briefings, element: <Agents view="briefings" /> },
  { path: path + "/briefings/:briefingId", title: heading.briefing, element: <Agents view="briefing" /> },
];
