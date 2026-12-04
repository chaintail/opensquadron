/**
 * tokens.json -> CSS custom properties, the two font faces and one class per type role.
 *
 * Variable names follow the rule the web shell already uses (apps/web/src/app/tokens.ts), so a
 * screen reads the same name whichever file feeds it:
 *   color.*           -> --color-*        space.<n>         -> --spacing-<n>
 *   radius.*          -> --radius-*       font.family.*     -> --font-*
 *   font.size.*       -> --text-*         font.weight.*     -> --font-weight-*
 *   font.lineHeight.* -> --leading-*      anything else     -> --<kebab path>
 * Numbers are px, except paths ending in `Ms` (ms, suffix dropped), weights, line heights and the
 * version, which stay unitless.
 */
import { HEADER_NOTE, at, isTree, kebab, leaves, num, parseColour, relativeLuminance, typeRoles, type TokenTree } from "../model.ts";

export function cssName(path: readonly string[]): string {
  const [group, sub, ...rest] = path;
  const tail = (parts: readonly (string | undefined)[]) => parts.filter((p): p is string => p !== undefined).map(kebab).join("-");
  switch (group) {
    case "color":
      return `--color-${tail([sub, ...rest])}`;
    case "space":
      return `--spacing-${tail([sub, ...rest])}`;
    case "radius":
      return `--radius-${tail([sub, ...rest])}`;
    case "font":
      if (sub === "family") return `--font-${tail(rest)}`;
      if (sub === "size") return `--text-${tail(rest)}`;
      if (sub === "weight") return `--font-weight-${tail(rest)}`;
      if (sub === "lineHeight") return `--leading-${tail(rest)}`;
      return `--${tail(path)}`;
    default: {
      const last = path[path.length - 1] ?? "";
      const named = last.endsWith("Ms") ? [...path.slice(0, -1), last.slice(0, -2)] : path;
      return `--${tail(named)}`;
    }
  }
}

export function cssValue(path: readonly string[], value: string | number): string {
  if (typeof value === "string") {
    // Inside type roles the family names a face and the case names a transform.
    if (path[0] === "type" && path[2] === "family") return `var(--font-${value})`;
    if (path[0] === "type" && path[2] === "case") return value === "upper" ? "uppercase" : "none";
    return value;
  }
  const last = path[path.length - 1] ?? "";
  if (last.endsWith("Ms")) return `${num(value)}ms`;
  if (path.includes("weight") || path.includes("lineHeight") || path[0] === "version") return num(value);
  return `${num(value)}px`;
}

function faces(tokens: TokenTree, fontBase: string): string[] {
  const face = at(tokens, ["font", "face"]);
  if (!isTree(face)) return [];
  return Object.entries(face).map(([, f]) => {
    if (!isTree(f)) throw new Error("font.face entries must be objects");
    return [
      "@font-face {",
      `  font-family: "${String(f["name"])}";`,
      `  src: url("${fontBase}${String(f["woff2"])}") format("woff2");`,
      `  font-weight: ${String(f["weightRange"])};`,
      `  font-stretch: ${String(f["widthRange"])};`,
      "  font-style: normal;",
      "  font-display: block;",
      "}",
    ].join("\n");
  });
}

function typeClasses(tokens: TokenTree): string[] {
  const narrowMax = at(tokens, ["layout", "narrowMax"]);
  const desktopMin = at(tokens, ["layout", "desktopMin"]);
  const out: string[] = [];
  const narrow: string[] = [];
  const desktop: string[] = [];
  for (const [name, role] of typeRoles(tokens)) {
    const v = (k: string) => `var(${cssName(["type", name, k])})`;
    out.push(
      [
        `.type-${kebab(name)} {`,
        `  font-family: ${v("family")};`,
        `  font-size: ${v("size")};`,
        `  font-weight: ${v("weight")};`,
        `  font-stretch: ${v("width")};`,
        `  line-height: ${v("lineHeight")};`,
        `  letter-spacing: ${v("tracking")};`,
        `  text-transform: ${v("case")};`,
        "  font-variant-numeric: var(--font-numeric);",
        "}",
      ].join("\n"),
    );
    if (role.sizeNarrow !== undefined) narrow.push(`  .type-${kebab(name)} { font-size: ${v("sizeNarrow")}; }`);
    if (role.sizeDesktop !== undefined) desktop.push(`  .type-${kebab(name)} { font-size: ${v("sizeDesktop")}; }`);
  }
  if (narrow.length > 0 && typeof narrowMax === "number") out.push([`@media (width <= ${num(narrowMax)}px) {`, ...narrow, "}"].join("\n"));
  if (desktop.length > 0 && typeof desktopMin === "number") out.push([`@media (width >= ${num(desktopMin)}px) {`, ...desktop, "}"].join("\n"));
  return out;
}

export interface CssOptions {
  /** URL prefix of the font files as seen from the written CSS file. */
  readonly fontBase: string;
}

export function toCss(tokens: TokenTree, options: CssOptions = { fontBase: "../fonts/" }): string {
  const base = at(tokens, ["color", "surface", "base"]);
  const scheme = typeof base === "string" && relativeLuminance(parseColour(base)) > 0.5 ? "light" : "dark";
  const seen = new Map<string, string>();
  const vars: string[] = [];
  for (const { path, value } of leaves(tokens)) {
    if (path.length === 1 && (path[0] === "name" || path[0] === "version")) continue;
    const name = cssName(path);
    const prior = seen.get(name);
    if (prior !== undefined) throw new Error(`${path.join(".")} and ${prior} both map to ${name}`);
    seen.set(name, path.join("."));
    vars.push(`  ${name}: ${cssValue(path, value)};`);
  }
  return [
    `/* ${HEADER_NOTE} */`,
    `/* Direction: ${String(tokens["name"])}, version ${String(tokens["version"])}. */`,
    "",
    ...faces(tokens, options.fontBase).flatMap((f) => [f, ""]),
    ":root {",
    `  color-scheme: ${scheme};`,
    ...vars,
    "}",
    "",
    ...typeClasses(tokens).flatMap((c) => [c, ""]),
  ].join("\n");
}
