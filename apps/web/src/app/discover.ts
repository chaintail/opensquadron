/**
 * Finds every screen and detail panel by folder. Adding a folder is the whole registration:
 * no file in the shell names a feature or a panel.
 */
import type { ComponentType } from "react";
import { buildPanels, buildRoutes, navRoutes } from "./registry.ts";
import type { RegistryProblem } from "./registry.ts";

const featureModules = import.meta.glob("../features/*/route.tsx", { eager: true });
const panelModules = import.meta.glob("../panels/*/panel.tsx", { eager: true });

const builtRoutes = buildRoutes(featureModules);
const builtPanels = buildPanels<never>(panelModules);

export const routes = builtRoutes.routes;
export const navigation = navRoutes(routes);
export const panels: ReadonlyMap<string, ComponentType<never>> = builtPanels.panels;

const problems: RegistryProblem[] = [...builtRoutes.problems, ...builtPanels.problems];
if (problems.length > 0) {
  const text = problems.map((p) => `${p.file}: ${p.message}`).join("\n");
  if (import.meta.env.DEV) throw new Error(`Folder registration failed:\n${text}`);
  console.error(`Folder registration skipped some modules:\n${text}`);
}
