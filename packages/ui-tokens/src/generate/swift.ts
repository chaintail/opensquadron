/**
 * tokens.json -> Swift constants for SwiftUI.
 *
 * Lengths and text sizes are `CGFloat` points, colours sRGB `Color`, durations whole milliseconds,
 * easing an `OSCurve` (the four control values of a cubic Bézier). Tracking stays in em
 * (`trackingEm`); the iOS kit multiplies it by the size for `.tracking(_:)`.
 */
import { HEADER_NOTE, at, camel, isTree, leaves, num, parseColour, parseShadow, pascal, typeRoles, type TokenTree } from "../model.ts";
import { SPECIAL, classify, nest, webOnly, type NativeKind, type Node } from "./native.ts";

const KEYWORDS = new Set([
  "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import", "init", "inout", "internal",
  "let", "open", "operator", "private", "protocol", "public", "rethrows", "static", "struct", "subscript", "typealias",
  "var", "break", "case", "continue", "default", "defer", "do", "else", "fallthrough", "for", "guard", "if", "in",
  "repeat", "return", "switch", "where", "while", "as", "Any", "catch", "false", "is", "nil", "super", "self", "Self",
  "throw", "throws", "true", "try",
]);

function ident(s: string): string {
  return KEYWORDS.has(s) ? `\`${s}\`` : s;
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function colour(v: string): string {
  const c = parseColour(v);
  const ch = (n: number) => `${n} / 255`;
  return `Color(.sRGB, red: ${ch(c.r)}, green: ${ch(c.g)}, blue: ${ch(c.b)}, opacity: ${num(c.a / 255)})`;
}

function render(name: string, k: NativeKind): string {
  const id = `public static let ${ident(camel(name))}`;
  switch (k.kind) {
    case "colour":
      return `${id} = ${colour(k.value)}`;
    case "easing":
      return `${id} = OSCurve(x1: ${num(k.value.x1)}, y1: ${num(k.value.y1)}, x2: ${num(k.value.x2)}, y2: ${num(k.value.y2)})`;
    case "durationMs":
    case "int":
      return `${id}: Int = ${Math.round(k.value)}`;
    case "ratio":
    case "percent":
    case "gridUnit":
    case "em":
      return `${id}: Double = ${num(k.value)}`;
    case "chars":
      return `/// Characters per line.\n${id}: Int = ${Math.round(k.value)}`;
    case "textSize":
    case "length":
      return `${id}: CGFloat = ${num(k.value)}`;
    case "string":
      return `${id} = ${quote(k.value)}`;
  }
}

function emit(node: Node, depth: number, top: boolean): string[] {
  const pad = "    ".repeat(depth);
  const name = top ? `OS${pascal(node.key)}` : pascal(node.key);
  const out = [`${pad}public enum ${name} {`];
  for (const child of node.children) {
    if (child.leaf) {
      const line = render(child.key, classify(child.leaf));
      out.push(...line.split("\n").map((l) => `${pad}    ${l}`));
    } else out.push(...emit(child, depth + 1, false));
  }
  out.push(`${pad}}`);
  return out;
}

function fonts(tokens: TokenTree): string[] {
  const face = at(tokens, ["font", "face"]);
  if (!isTree(face)) return [];
  const out = ["public enum OSFontFace {"];
  for (const [key, f] of Object.entries(face)) {
    if (!isTree(f)) continue;
    const [wMin = 0, wMax = 0] = String(f["weightRange"]).split(/\s+/).map(Number);
    const [dMin = 0, dMax = 0] = String(f["widthRange"]).split(/\s+/).map((s) => Number(s.replace("%", "")));
    out.push(
      `    public enum ${pascal(key)} {`,
      `        /// Family name registered by ${String(f["ttf"])}.`,
      `        public static let name = ${quote(String(f["name"]))}`,
      `        public static let file = ${quote(String(f["ttf"]))}`,
      `        public static let weightMin: Double = ${num(wMin)}`,
      `        public static let weightMax: Double = ${num(wMax)}`,
      `        public static let widthMin: Double = ${num(dMin)}`,
      `        public static let widthMax: Double = ${num(dMax)}`,
      "    }",
    );
  }
  out.push("}");
  return out;
}

function types(tokens: TokenTree): string[] {
  const out = ["public enum OSType {"];
  for (const [name, r] of typeRoles(tokens)) {
    out.push(
      `    public static let ${ident(camel(name))} = OSTypeRole(`,
      `        family: .${r.family},`,
      `        size: ${num(r.size)},`,
      `        sizeDesktop: ${num(r.sizeDesktop ?? r.size)},`,
      `        sizeNarrow: ${num(r.sizeNarrow ?? r.size)},`,
      `        weight: ${num(r.weight)},`,
      `        width: ${num(r.width)},`,
      `        lineHeight: ${num(r.lineHeight)},`,
      `        trackingEm: ${num(r.tracking)},`,
      `        uppercase: ${r.uppercase}`,
      "    )",
    );
  }
  out.push("}");
  return out;
}

function elevation(tokens: TokenTree): string[] {
  const group = tokens["elevation"];
  if (!isTree(group)) return [];
  const out = ["public enum OSElevation {"];
  for (const [name, v] of Object.entries(group)) {
    const layers = parseShadow(String(v)).map(
      (l) => `        OSShadowLayer(x: ${num(l.x)}, y: ${num(l.y)}, blur: ${num(l.blur)}, spread: ${num(l.spread)}, color: ${colour(l.colour)}),`,
    );
    out.push(`    public static let ${ident(camel(name))}: [OSShadowLayer] = [`, ...layers, "    ]");
  }
  out.push("}");
  return out;
}

export function toSwift(tokens: TokenTree): string {
  const all = leaves(tokens);
  const groups: string[] = [];
  for (const key of Object.keys(tokens)) {
    if (SPECIAL.has(key)) continue;
    const list = all.filter((l) => l.path[0] === key && !webOnly(l.path));
    if (list.length === 0) continue;
    groups.push(...emit(nest(key, list), 0, true), "");
  }
  return [
    `// ${HEADER_NOTE}`,
    "",
    "import SwiftUI",
    "",
    "public enum OSTokens {",
    `    public static let name = ${quote(String(tokens["name"]))}`,
    `    public static let version: Int = ${Math.round(Number(tokens["version"]))}`,
    "}",
    "",
    "public enum OSFontFamily: Sendable {",
    "    case sans",
    "    case mono",
    "}",
    "",
    "/// One type role: size in points, weight and width axis values, line height as a multiple of size, tracking in em.",
    "public struct OSTypeRole: Sendable {",
    "    public let family: OSFontFamily",
    "    public let size: CGFloat",
    "    public let sizeDesktop: CGFloat",
    "    public let sizeNarrow: CGFloat",
    "    public let weight: Double",
    "    public let width: Double",
    "    public let lineHeight: Double",
    "    public let trackingEm: Double",
    "    public let uppercase: Bool",
    "}",
    "",
    "/// Control values of a cubic Bézier timing curve.",
    "public struct OSCurve: Sendable {",
    "    public let x1: Double",
    "    public let y1: Double",
    "    public let x2: Double",
    "    public let y2: Double",
    "}",
    "",
    "public struct OSShadowLayer: Sendable {",
    "    public let x: CGFloat",
    "    public let y: CGFloat",
    "    public let blur: CGFloat",
    "    public let spread: CGFloat",
    "    public let color: Color",
    "}",
    "",
    ...groups,
    ...fonts(tokens),
    "",
    ...types(tokens),
    "",
    ...elevation(tokens),
    "",
  ].join("\n");
}
