/**
 * Path matching for the folder-registered routes. Pure; tested under `node --test`.
 */
import type { Route, Segment } from "./registry.ts";

export type Params = Readonly<Record<string, string>>;

export interface Match {
  route: Route;
  params: Params;
}

function matchSegments(segments: Segment[], parts: string[]): Record<string, string> | null {
  if (segments.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as Segment;
    const part = parts[i] as string;
    if (seg.kind === "static") {
      if (seg.value !== part) return null;
    } else {
      let value: string;
      try {
        value = decodeURIComponent(part);
      } catch {
        return null;
      }
      if (value === "") return null;
      params[seg.name] = value;
    }
  }
  return params;
}

/** Static segments win over parameters, position by position: `/s/new` beats `/s/:multisig`. */
function specificity(a: Route, b: Route): number {
  for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
    const x = (a.segments[i] as Segment).kind === "static" ? 0 : 1;
    const y = (b.segments[i] as Segment).kind === "static" ? 0 : 1;
    if (x !== y) return x - y;
  }
  return 0;
}

export function splitPath(pathname: string): string[] {
  const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return trimmed === "/" || trimmed === "" ? [] : trimmed.slice(1).split("/");
}

export function matchRoute(routes: readonly Route[], pathname: string): Match | null {
  const parts = splitPath(pathname);
  const candidates = routes.filter((r) => r.segments.length === parts.length).sort(specificity);
  for (const route of candidates) {
    const params = matchSegments(route.segments, parts);
    if (params) return { route, params };
  }
  return null;
}

/** Fills a route pattern. Returns null when a parameter has no value. */
export function fillPath(segments: readonly Segment[], params: Params): string | null {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "static") parts.push(seg.value);
    else {
      const value = params[seg.name];
      if (value === undefined || value === "") return null;
      parts.push(encodeURIComponent(value));
    }
  }
  return "/" + parts.join("/");
}

/** Inspecting one linked proposal leaves the device's current squadron unchanged.
 * Even invalid or wrong-network links must reach validation before any target read. */
export function isNestedReview(route: string | undefined, search: string): boolean {
  return route === "/s/:multisig/proposals/:index" && new URLSearchParams(search).getAll("review").includes("nested");
}
