/**
 * Screens and detail panels register by folder.
 *
 * Screen: `src/features/<name>/route.tsx` with these named exports:
 *   export const path = "/s/:multisig/assets";        // starts with "/", `:name` marks a parameter
 *   export const title = "Assets";                     // sentence case, shown in navigation and the tab title
 *   export const nav = { order: 30 };                 // optional: listed in navigation, lowest order first
 *   export const element = <Assets />;                // a React element, or a component
 *   export const routes = [{ path, title, element }];  // optional: more routes from the same folder, never in navigation
 *
 * Detail panel: `src/panels/<DetailPanelId>/panel.tsx` with a default export: a component taking
 * `DetailPanelInput`. The proposal detail renders the panels that exist, in `DETAIL_PANEL_ORDER`.
 *
 * Nothing here imports React at runtime, so the rules are tested under `node --test`.
 */
import type { ComponentType, ReactNode } from "react";

export interface NavEntry {
  /** Position in navigation; lower comes first. Ties sort by title. */
  order: number;
  /** Shorter label for navigation; defaults to the title. */
  label?: string;
}

export interface RouteDef {
  path: string;
  title: string;
  nav?: NavEntry;
  element: ReactNode | ComponentType;
}

export interface Route extends RouteDef {
  /** Feature folder name. */
  feature: string;
  /** Pattern segments, parsed once. */
  segments: Segment[];
}

export type Segment = { kind: "static"; value: string } | { kind: "param"; name: string };

export interface RegistryProblem {
  file: string;
  message: string;
}

const FEATURE_FILE = /\/features\/([^/]+)\/route\.tsx$/;
const PANEL_FILE = /\/panels\/([^/]+)\/panel\.tsx$/;
const PARAM = /^:[A-Za-z][A-Za-z0-9]*$/;
const STATIC = /^[A-Za-z0-9._~-]+$/;

export function parsePath(path: string): Segment[] | string {
  if (!path.startsWith("/")) return "path must start with /";
  if (path !== "/" && path.endsWith("/")) return "path must not end with /";
  const parts = path === "/" ? [] : path.slice(1).split("/");
  const segments: Segment[] = [];
  const names = new Set<string>();
  for (const part of parts) {
    if (PARAM.test(part)) {
      const name = part.slice(1);
      if (names.has(name)) return `parameter :${name} appears twice`;
      names.add(name);
      segments.push({ kind: "param", name });
    } else if (STATIC.test(part)) {
      segments.push({ kind: "static", value: part });
    } else {
      return `segment "${part}" is not a plain word or a :parameter`;
    }
  }
  return segments;
}

/** The pattern with parameter names erased, so `/s/:a` and `/s/:b` collide. */
function shape(segments: Segment[]): string {
  return "/" + segments.map((s) => (s.kind === "static" ? s.value : ":")).join("/");
}

function isElementLike(v: unknown): boolean {
  if (typeof v === "function") return true;
  if (typeof v === "string" || typeof v === "number") return true;
  return typeof v === "object" && v !== null && "$$typeof" in v;
}

function readDef(raw: Record<string, unknown>, where: string, allowNav: boolean): RouteDef | string {
  const { path, title, nav, element } = raw;
  if (typeof path !== "string") return `${where}: path must be a string`;
  if (typeof title !== "string" || title.trim() === "") return `${where}: title must be a non-empty string`;
  if (!isElementLike(element)) return `${where}: element must be a React element or a component`;
  if (nav !== undefined) {
    if (!allowNav) return `${where}: only the folder's main route can be in navigation`;
    if (typeof nav !== "object" || nav === null) return `${where}: nav must be an object`;
    const n = nav as Record<string, unknown>;
    if (typeof n.order !== "number" || !Number.isFinite(n.order)) return `${where}: nav.order must be a number`;
    if (n.label !== undefined && (typeof n.label !== "string" || n.label.trim() === "")) return `${where}: nav.label must be a non-empty string`;
  }
  return { path, title, element: element as RouteDef["element"], ...(nav === undefined ? {} : { nav: nav as NavEntry }) };
}

/**
 * Builds the route table from `import.meta.glob("../features/*\/route.tsx", { eager: true })`.
 * A module that breaks the convention is left out and reported; the rest still load.
 */
export function buildRoutes(modules: Record<string, unknown>): { routes: Route[]; problems: RegistryProblem[] } {
  const routes: Route[] = [];
  const problems: RegistryProblem[] = [];
  const shapes = new Map<string, string>();

  for (const file of Object.keys(modules).sort()) {
    const match = FEATURE_FILE.exec(file);
    if (!match) {
      problems.push({ file, message: "not a features/<name>/route.tsx file" });
      continue;
    }
    const feature = match[1] as string;
    const mod = modules[file];
    if (typeof mod !== "object" || mod === null) {
      problems.push({ file, message: "module did not load" });
      continue;
    }
    const m = mod as Record<string, unknown>;
    const defs: { def: RouteDef | string }[] = [{ def: readDef(m, "route", true) }];
    if (m.routes !== undefined) {
      if (!Array.isArray(m.routes)) defs.push({ def: "routes must be an array" });
      else m.routes.forEach((r: unknown, i: number) =>
        defs.push({ def: typeof r === "object" && r !== null ? readDef(r as Record<string, unknown>, `routes[${i}]`, false) : `routes[${i}] must be an object` }));
    }
    for (const { def } of defs) {
      if (typeof def === "string") {
        problems.push({ file, message: def });
        continue;
      }
      const segments = parsePath(def.path);
      if (typeof segments === "string") {
        problems.push({ file, message: `${def.path}: ${segments}` });
        continue;
      }
      const key = shape(segments);
      const owner = shapes.get(key);
      if (owner !== undefined) {
        problems.push({ file, message: `${def.path} is already registered by ${owner}` });
        continue;
      }
      shapes.set(key, feature);
      routes.push({ ...def, feature, segments });
    }
  }
  return { routes, problems };
}

/** Routes listed in navigation, in order. */
export function navRoutes(routes: readonly Route[]): Route[] {
  return routes
    .filter((r) => r.nav !== undefined)
    .sort((a, b) => (a.nav as NavEntry).order - (b.nav as NavEntry).order || a.title.localeCompare(b.title));
}

/** Builds the panel table from `import.meta.glob("../panels/*\/panel.tsx", { eager: true })`. */
export function buildPanels<P>(modules: Record<string, unknown>): { panels: Map<string, ComponentType<P>>; problems: RegistryProblem[] } {
  const panels = new Map<string, ComponentType<P>>();
  const problems: RegistryProblem[] = [];
  for (const file of Object.keys(modules).sort()) {
    const match = PANEL_FILE.exec(file);
    if (!match) {
      problems.push({ file, message: "not a panels/<DetailPanelId>/panel.tsx file" });
      continue;
    }
    const mod = modules[file];
    const component = typeof mod === "object" && mod !== null ? (mod as { default?: unknown }).default : undefined;
    if (typeof component !== "function") {
      problems.push({ file, message: "default export must be a component" });
      continue;
    }
    panels.set(match[1] as string, component as ComponentType<P>);
  }
  return { panels, problems };
}

/** The panels that exist, in the given order. Ids in the order without a folder are skipped. */
export function orderedPanels<P>(panels: ReadonlyMap<string, ComponentType<P>>, order: readonly string[]): { id: string; Panel: ComponentType<P> }[] {
  const out: { id: string; Panel: ComponentType<P> }[] = [];
  for (const id of order) {
    const Panel = panels.get(id);
    if (Panel) out.push({ id, Panel });
  }
  return out;
}
