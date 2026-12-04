/**
 * Turns the design tokens into CSS for Tailwind.
 *
 * The token file is read only through `@opensquadron/ui-tokens`. Names are derived from the
 * token paths, so new or changed values in tokens.json reach the web build without edits here.
 *
 * Tailwind namespaces fed from the tokens (and reset first, so screen code cannot reach a
 * Tailwind default colour, size, radius or font):
 *   color.*            -> --color-*        (bg-surface-base, text-text-primary, border-line-subtle)
 *   space.<n>          -> --spacing-<n>    (p-4, gap-2, h-7)
 *   radius.*           -> --radius-*       (rounded-md)
 *   font.family.*      -> --font-*         (font-sans, font-mono)
 *   font.size.*        -> --text-*         (text-sm, text-display)
 *   font.weight.*      -> --font-weight-*  (font-medium)
 *   font.lineHeight.*  -> --leading-*      (leading-tight)
 * Every other token becomes a plain custom property on :root, for example
 * layout.touchTarget -> --layout-touch-target and motion.fastMs -> --motion-fast.
 * Inside type roles the family names a face and the case names a transform, as in the generated
 * tokens.css: type.label.family "sans" -> var(--font-sans), type.tag.case "upper" -> uppercase.
 *
 * One value is derived rather than copied: Tailwind's `md` breakpoint is layout.desktopMin, so the
 * phone layout (app bar, tab bar) holds below 1100 px and the sidebar layout starts there.
 *
 * Night is the palette on :root (`color-scheme: dark`). The `day` key of the token tree holds the day
 * palette under the same role names; it is written after :root the way out/tokens.css writes it:
 * for a light system setting unless the person chose night, and whenever they chose day
 * (`data-theme` on the root element, set by the shell's theme control). Font faces become
 * `@font-face` rules in tokens.css and are not custom properties here.
 */

type TokenTree = { readonly [key: string]: TokenValue };
type TokenValue = string | number | TokenTree;

export interface ThemeCss {
  /** A Tailwind `@theme` block. */
  theme: string;
  /** Plain custom properties for tokens outside Tailwind's namespaces, then the day palette. */
  root: string;
  /** The day palette's variables, name to value. */
  day: Map<string, string>;
  /** Every variable written, name to value, for tests and checks. */
  vars: Map<string, string>;
}

const RESET = ["--color-*", "--spacing", "--spacing-*", "--radius-*", "--font-*", "--text-*", "--font-weight-*", "--leading-*"];

function kebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function isTree(v: TokenValue): v is TokenTree {
  return typeof v === "object" && v !== null;
}

/** Unit for a numeric token, decided by its path. */
function withUnit(path: string[], value: number): { name: string[]; css: string } {
  const last = path[path.length - 1] ?? "";
  if (last.endsWith("Ms")) return { name: [...path.slice(0, -1), last.slice(0, -2)], css: `${value}ms` };
  if (path.includes("weight") || path.includes("lineHeight") || path[0] === "version") return { name: path, css: String(value) };
  return { name: path, css: `${value}px` };
}

function themeName(path: string[]): string | null {
  const [group, sub, ...rest] = path;
  const tail = (parts: (string | undefined)[]) => parts.filter((p): p is string => p !== undefined).map(kebab).join("-");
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
      return null;
    default:
      return null;
  }
}

/** The CSS value of a token leaf. */
function cssValue(path: string[], value: string): string {
  if (path[0] === "type" && path[2] === "family") return `var(--font-${value})`;
  if (path[0] === "type" && path[2] === "case") return value === "upper" ? "uppercase" : "none";
  return value;
}

function derived(tokens: TokenTree): string[] {
  const layout = tokens.layout;
  const desktopMin = layout !== undefined && isTree(layout) ? layout.desktopMin : undefined;
  return typeof desktopMin === "number" ? [`  --breakpoint-md: ${desktopMin}px;`] : [];
}

function walk(node: TokenTree, path: string[], out: (path: string[], value: string | number) => void): void {
  for (const [key, value] of Object.entries(node)) {
    if (isTree(value)) walk(value, [...path, key], out);
    else out([...path, key], value);
  }
}

export function tokensToThemeCss(tokens: TokenTree): ThemeCss {
  const theme: string[] = [];
  const root: string[] = ["  color-scheme: dark;"];
  const vars = new Map<string, string>();
  walk(tokens, [], (path, value) => {
    if (path.length === 1 && (path[0] === "name" || path[0] === "version")) return;
    if (path[0] === "day") return;
    if (path[0] === "font" && path[1] === "face") return;
    const { name, css } = typeof value === "number" ? withUnit(path, value) : { name: path, css: cssValue(path, value) };
    const inTheme = themeName(name);
    const varName = inTheme ?? `--${name.map(kebab).join("-")}`;
    vars.set(varName, css);
    (inTheme ? theme : root).push(`  ${varName}: ${css};`);
  });
  const day = new Map<string, string>();
  const dayTree = tokens.day;
  if (dayTree !== undefined && isTree(dayTree)) {
    walk(dayTree, [], (path, value) => {
      const { name, css } = typeof value === "number" ? withUnit(path, value) : { name: path, css: cssValue(path, value) };
      const varName = themeName(name) ?? `--${name.map(kebab).join("-")}`;
      if (!vars.has(varName)) throw new Error(`day.${path.join(".")} has no night role named ${varName}`);
      day.set(varName, css);
    });
  }
  const dayLines = (indent: string) => [`${indent}color-scheme: light;`, ...[...day].map(([k, v]) => `${indent}${k}: ${v};`)];
  const dayCss =
    day.size === 0
      ? []
      : [
          "@media (prefers-color-scheme: light) {",
          '  :root:not([data-theme="night"]) {',
          ...dayLines("    "),
          "  }",
          "}",
          ':root[data-theme="day"] {',
          ...dayLines("  "),
          "}",
        ];
  return {
    theme: ["@theme static {", ...RESET.map((r) => `  ${r}: initial;`), ...theme, ...derived(tokens), "}"].join("\n"),
    root: [":root {", ...root, "}", ...dayCss].join("\n"),
    vars,
    day,
  };
}
