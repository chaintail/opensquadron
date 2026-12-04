/**
 * tokens.json -> Swift constants for SwiftUI.
 *
 * Lengths and text sizes are `CGFloat` points, colours sRGB `Color`, durations whole milliseconds,
 * easing an `OSCurve` (the four control values of a cubic Bézier). Tracking stays in em
 * (`trackingEm`); the iOS kit multiplies it by the size for `.tracking(_:)`.
 */
import { DAY, HEADER_NOTE, at, camel, dayLeaves, faces, isTree, leaves, num, parseColour, parseShadow, pascal, typeRoles, type TokenTree } from "../model.ts";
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
  const list = faces(tokens);
  if (list.length === 0) return [];
  const out = ["public enum OSFontFace {"];
  for (const f of list) {
    out.push(
      `    public enum ${pascal(f.family)} {`,
      "        /// Family name the files register.",
      `        public static let name = ${quote(f.name)}`,
      "        /// One file per entry (list in UIAppFonts), with the weights and widths it covers.",
      "        public static let files: [OSFontFile] = [",
      ...f.files.map(
        (x) =>
          `            OSFontFile(file: ${quote(`${x.base}.ttf`)}, postScriptName: ${quote(x.postScriptName)}, weightMin: ${num(x.weightMin)}, weightMax: ${num(x.weightMax)}, widthMin: ${num(f.widthMin)}, widthMax: ${num(f.widthMax)}),`,
      ),
      "        ]",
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

function elevation(group: unknown, name: string): string[] {
  if (!isTree(group as TokenTree)) return [];
  const out = [`public enum ${name} {`];
  for (const [role, v] of Object.entries(group as TokenTree)) {
    const layers = parseShadow(String(v)).map(
      (l) => `        OSShadowLayer(x: ${num(l.x)}, y: ${num(l.y)}, blur: ${num(l.blur)}, spread: ${num(l.spread)}, color: ${colour(l.colour)}),`,
    );
    out.push(`    public static let ${ident(camel(role))}: [OSShadowLayer] = [`, ...layers, "    ]");
  }
  out.push("}");
  return out;
}

/** The day palette, under the same names as `OSColor` (night). */
function dayColour(tokens: TokenTree): string[] {
  const list = dayLeaves(tokens)
    .filter((l) => l.path[0] === "color")
    .map((l) => ({ ...l, path: ["colorDay", ...l.path.slice(1)] }));
  return list.length === 0 ? [] : [...emit(nest("colorDay", list), 0, true), ""];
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
    "    case brand",
    "}",
    "",
    "/// One font file, its PostScript name and the weight and width axis values it covers.",
    "public struct OSFontFile: Sendable {",
    "    public let file: String",
    "    public let postScriptName: String",
    "    public let weightMin: Double",
    "    public let weightMax: Double",
    "    public let widthMin: Double",
    "    public let widthMax: Double",
    "}",
    "",
    "// Two palettes with the same names: OSColor and OSElevation are night (also the palette when the",
    "// system states no preference); OSColorDay and OSElevationDay are day. Follow the system setting.",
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
    ...dayColour(tokens),
    ...fonts(tokens),
    "",
    ...types(tokens),
    "",
    ...elevation(tokens["elevation"], "OSElevation"),
    "",
    ...elevation(at(tokens, [DAY, "elevation"]), "OSElevationDay"),
    "",
  ].join("\n");
}
