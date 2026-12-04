/**
 * The token tree and the rules every generator shares: how a leaf is classified, how a colour is
 * read, and how a path becomes a name. Generators never hard-code a token value; they read it here.
 */

export type TokenValue = string | number | TokenTree;
export interface TokenTree {
  readonly [key: string]: TokenValue;
}

export interface Leaf {
  readonly path: readonly string[];
  readonly value: string | number;
}

export function isTree(v: TokenValue | undefined): v is TokenTree {
  return typeof v === "object" && v !== null;
}

/** Every leaf in file order. */
export function leaves(tree: TokenTree, path: readonly string[] = []): Leaf[] {
  const out: Leaf[] = [];
  for (const [key, value] of Object.entries(tree)) {
    if (isTree(value)) out.push(...leaves(value, [...path, key]));
    else out.push({ path: [...path, key], value });
  }
  return out;
}

export function at(tree: TokenTree, path: readonly string[]): TokenValue | undefined {
  let node: TokenValue | undefined = tree;
  for (const key of path) {
    if (!isTree(node)) return undefined;
    node = node[key];
  }
  return node;
}

export function kebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** `fooBar` -> `FooBar`; numeric keys become `Step<n>`. */
export function pascal(s: string): string {
  if (/^\d/.test(s)) return `Step${s}`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `FooBar` -> `fooBar`; numeric keys become `step<n>`. */
export function camel(s: string): string {
  if (/^\d/.test(s)) return `step${s}`;
  return s.charAt(0).toLowerCase() + s.slice(1);
}

// ---------------------------------------------------------------------------------------------
// Colours

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** 0..255 */
  readonly a: number;
}

const HEX = /^#([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$/;
const RGBA = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0?\.\d+|0|1(?:\.0+)?)\s*\)$/;

export function isColour(v: unknown): v is string {
  return typeof v === "string" && (HEX.test(v) || RGBA.test(v));
}

export function parseColour(v: string): Rgba {
  const hex = HEX.exec(v);
  if (hex) {
    const rgb = hex[1] ?? "";
    return {
      r: parseInt(rgb.slice(0, 2), 16),
      g: parseInt(rgb.slice(2, 4), 16),
      b: parseInt(rgb.slice(4, 6), 16),
      a: hex[2] === undefined ? 255 : parseInt(hex[2], 16),
    };
  }
  const m = RGBA.exec(v);
  if (!m) throw new Error(`not a colour: ${v}`);
  const channel = (s: string | undefined) => {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`colour channel out of range in ${v}`);
    return n;
  };
  return { r: channel(m[1]), g: channel(m[2]), b: channel(m[3]), a: Math.round(Number(m[4]) * 255) };
}

function hex2(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, "0");
}

/** `0xAARRGGBB` for Compose. */
export function argbLiteral(c: Rgba): string {
  return `0x${hex2(c.a)}${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
}

export function relativeLuminance(c: Rgba): number {
  const lin = (n: number) => {
    const s = n / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG 2.2 contrast ratio of two opaque colours. */
export function contrast(a: string, b: string): number {
  const la = relativeLuminance(parseColour(a));
  const lb = relativeLuminance(parseColour(b));
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// ---------------------------------------------------------------------------------------------
// Other value forms

export interface Bezier {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

const BEZIER = /^cubic-bezier\(\s*([\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*([\d.]+)\s*,\s*(-?[\d.]+)\s*\)$/;

export function parseBezier(v: string): Bezier | undefined {
  const m = BEZIER.exec(v);
  if (!m) return undefined;
  return { x1: Number(m[1]), y1: Number(m[2]), x2: Number(m[3]), y2: Number(m[4]) };
}

export interface ShadowLayer {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly colour: string;
}

/** Parses `0 1px 0 rgba(...), 0 10px 30px -18px rgba(...)`. */
export function parseShadow(v: string): ShadowLayer[] {
  return v.split(/,(?![^(]*\))/).map((layer) => {
    const m = /^\s*((?:-?[\d.]+(?:px)?\s+){1,3}-?[\d.]+(?:px)?)\s+(.+?)\s*$/.exec(layer);
    if (!m) throw new Error(`not a shadow layer: ${layer}`);
    const lengths = (m[1] ?? "").trim().split(/\s+/).map((s) => Number(s.replace("px", "")));
    const colour = m[2] ?? "";
    if (!isColour(colour)) throw new Error(`shadow colour is not a colour: ${colour}`);
    const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
    return { x, y, blur, spread, colour };
  });
}

/** Number of a `"<n>%"`, `"<n>em"`, `"<n>ch"` or plain numeric string; undefined otherwise. */
export function unitNumber(v: string, unit: "%" | "em" | "ch" | ""): number | undefined {
  if (!v.endsWith(unit)) return undefined;
  const body = unit === "" ? v : v.slice(0, -unit.length);
  if (!/^-?\d*\.?\d+$/.test(body)) return undefined;
  return Number(body);
}

export function isPathData(v: string): boolean {
  return /^M[\d.\s-]+(?:[LZ][\d.\s-]*)*Z$/.test(v);
}

/** Four numbers of a viewBox string. */
export function parseViewBox(v: string): [number, number, number, number] | undefined {
  const parts = v.trim().split(/\s+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

/** Shortest decimal for a number; generated files never carry float noise. */
export function num(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  return String(Number(n.toFixed(6)));
}

// ---------------------------------------------------------------------------------------------
// Type roles

export interface TypeRole {
  readonly family: "sans" | "mono";
  readonly size: number;
  readonly sizeDesktop?: number;
  readonly sizeNarrow?: number;
  readonly weight: number;
  /** font-stretch percentage */
  readonly width: number;
  readonly lineHeight: number;
  /** letter spacing in em */
  readonly tracking: number;
  readonly uppercase: boolean;
}

export function typeRoles(tokens: TokenTree): [string, TypeRole][] {
  const type = tokens["type"];
  if (!isTree(type)) return [];
  return Object.entries(type).map(([name, raw]) => {
    if (!isTree(raw)) throw new Error(`type.${name} is not a role`);
    const str = (k: string) => {
      const v = raw[k];
      if (typeof v !== "string") throw new Error(`type.${name}.${k} must be a string`);
      return v;
    };
    const n = (k: string) => {
      const v = raw[k];
      if (typeof v !== "number") throw new Error(`type.${name}.${k} must be a number`);
      return v;
    };
    const opt = (k: string) => (raw[k] === undefined ? undefined : n(k));
    const family = str("family");
    if (family !== "sans" && family !== "mono") throw new Error(`type.${name}.family must be sans or mono`);
    const width = unitNumber(str("width"), "%");
    const tracking = unitNumber(str("tracking"), "em");
    if (width === undefined) throw new Error(`type.${name}.width must be a percentage`);
    if (tracking === undefined) throw new Error(`type.${name}.tracking must be in em`);
    const kase = str("case");
    if (kase !== "upper" && kase !== "none") throw new Error(`type.${name}.case must be upper or none`);
    const role: TypeRole = {
      family,
      size: n("size"),
      ...(opt("sizeDesktop") === undefined ? {} : { sizeDesktop: n("sizeDesktop") }),
      ...(opt("sizeNarrow") === undefined ? {} : { sizeNarrow: n("sizeNarrow") }),
      weight: n("weight"),
      width,
      lineHeight: n("lineHeight"),
      tracking,
      uppercase: kase === "upper",
    };
    return [name, role];
  });
}

export const HEADER_NOTE = "Generated by @opensquadron/ui-tokens from tokens.json. Do not edit; change tokens.json and run the build.";
