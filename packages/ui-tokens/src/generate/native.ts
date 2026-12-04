/**
 * Shared classification for the Kotlin and Swift generators. A leaf's kind comes from its value
 * form and its path, never from its name alone, so new tokens of a known form need no code change.
 */
import { isColour, isPathData, parseBezier, unitNumber, type Bezier, type Leaf } from "../model.ts";

export type NativeKind =
  | { readonly kind: "colour"; readonly value: string }
  | { readonly kind: "easing"; readonly value: Bezier }
  | { readonly kind: "durationMs"; readonly value: number }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "ratio"; readonly value: number }
  | { readonly kind: "percent"; readonly value: number }
  | { readonly kind: "em"; readonly value: number }
  | { readonly kind: "chars"; readonly value: number }
  | { readonly kind: "textSize"; readonly value: number }
  | { readonly kind: "length"; readonly value: number }
  | { readonly kind: "gridUnit"; readonly value: number }
  | { readonly kind: "string"; readonly value: string };

/** Top-level groups the native generators render through their own code. */
export const SPECIAL = new Set(["name", "version", "type", "elevation", "day"]);

/** Leaves that only make sense on the web (CSS font stacks and font file descriptors). */
export function webOnly(path: readonly string[]): boolean {
  return path[0] === "font" && (path[1] === "family" || path[1] === "face");
}

export function classify(leaf: Leaf): NativeKind {
  const { path, value } = leaf;
  const last = path[path.length - 1] ?? "";
  if (typeof value === "number") {
    if (last.endsWith("Ms")) return { kind: "durationMs", value };
    if (path.includes("weight") || path[0] === "version") return { kind: "int", value };
    if (path.includes("lineHeight")) return { kind: "ratio", value };
    if (path[0] === "font" && path[1] === "size") return { kind: "textSize", value };
    if (path[0] === "appIcon") return { kind: "gridUnit", value };
    return { kind: "length", value };
  }
  if (isColour(value)) return { kind: "colour", value };
  const bezier = parseBezier(value);
  if (bezier) return { kind: "easing", value: bezier };
  if (value === "tabular-nums") return { kind: "string", value: "tnum" };
  if (isPathData(value)) return { kind: "string", value };
  const pct = unitNumber(value, "%");
  if (pct !== undefined) return { kind: "percent", value: pct };
  const em = unitNumber(value, "em");
  if (em !== undefined) return { kind: "em", value: em };
  const ch = unitNumber(value, "ch");
  if (ch !== undefined) return { kind: "chars", value: ch };
  const plain = unitNumber(value, "");
  if (plain !== undefined) return { kind: "ratio", value: plain };
  return { kind: "string", value };
}

export interface Node {
  readonly key: string;
  readonly children: Node[];
  readonly leaf?: Leaf;
}

/** Rebuilds the nesting of a group from its leaves (file order kept). */
export function nest(group: string, list: readonly Leaf[]): Node {
  const root: Node = { key: group, children: [] };
  for (const leaf of list) {
    let node = root;
    const rest = leaf.path.slice(1);
    rest.forEach((key, i) => {
      if (i === rest.length - 1) {
        node.children.push({ key, children: [], leaf });
        return;
      }
      let next = node.children.find((c) => c.key === key && c.leaf === undefined);
      if (!next) {
        next = { key, children: [] };
        node.children.push(next);
      }
      node = next;
    });
  }
  return root;
}

/** Android resource name for a font file: `OSSans-Light.ttf` -> `os_sans_light`, `MartianMono.ttf` -> `martian_mono`. */
export function androidResourceName(file: string): string {
  return file
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .toLowerCase();
}
