/**
 * Finds every screen and detail panel by folder. Adding a folder is the whole registration:
 * no file in the shell names a feature or a panel.
 */
import { createElement, lazy, type ComponentType } from "react";
import type { DetailPanelInput } from "@opensquadron/contracts";
import { buildPanels, buildRoutes, navRoutes } from "./registry.ts";
import type { RegistryProblem } from "./registry.ts";

const featureModules = import.meta.glob("../features/*/route.tsx", { eager: true });
// Discover panel names synchronously. The proposal route waits for its
// actual review panels under the page boundary before exposing controls.
type Panel = ComponentType<DetailPanelInput>;
const panelLoaders = import.meta.glob<{ default: Panel }>("../panels/*/panel.tsx");
const panelModules = Object.fromEntries(Object.entries(panelLoaders).map(([file, load]) => {
  const Detail = lazy(async () => {
    const module = await load();
    if (typeof module.default !== "function") throw new Error("Expected a component from " + file);
    return module;
  });
  return [file, { default: (props: DetailPanelInput) => createElement(Detail, props) }];
}));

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
