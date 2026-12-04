/**
 * tokens.json -> Kotlin constants for Compose (`opensquadron.ui.tokens`).
 *
 * Lengths are `Dp`, text sizes and tracking `TextUnit`, colours `Color`, durations whole
 * milliseconds, easing `CubicBezierEasing`. Type roles become `OsTypeRole` values; the Android kit
 * turns a role into a `TextStyle` with the variable font's weight and width axes.
 */
import { HEADER_NOTE, argbLiteral, at, camel, isTree, leaves, num, parseColour, parseShadow, pascal, typeRoles, type TokenTree } from "../model.ts";
import { SPECIAL, androidResourceName, classify, nest, webOnly, type NativeKind, type Node } from "./native.ts";

const KEYWORDS = new Set([
  "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in", "interface", "is", "null",
  "object", "package", "return", "super", "this", "throw", "true", "try", "typealias", "typeof", "val", "var", "when", "while",
]);

function ident(s: string): string {
  return KEYWORDS.has(s) ? `\`${s}\`` : s;
}

function float(n: number): string {
  return `${num(n)}f`;
}

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$")}"`;
}

function unit(n: number, u: "dp" | "sp" | "em"): string {
  return n < 0 ? `(${num(n)}).${u}` : `${num(n)}.${u}`;
}

function colour(v: string): string {
  return `Color(${argbLiteral(parseColour(v))})`;
}

function render(name: string, k: NativeKind): string {
  const id = ident(camel(name));
  switch (k.kind) {
    case "colour":
      return `val ${id} = ${colour(k.value)}`;
    case "easing":
      return `val ${id} = CubicBezierEasing(${float(k.value.x1)}, ${float(k.value.y1)}, ${float(k.value.x2)}, ${float(k.value.y2)})`;
    case "durationMs":
    case "int":
      return `const val ${id} = ${Math.round(k.value)}`;
    case "ratio":
    case "percent":
    case "gridUnit":
      return `const val ${id} = ${float(k.value)}`;
    case "em":
      return `val ${id} = ${unit(k.value, "em")}`;
    case "chars":
      return `/** Characters per line. */\n    const val ${id} = ${Math.round(k.value)}`;
    case "textSize":
      return `val ${id} = ${unit(k.value, "sp")}`;
    case "length":
      return `val ${id} = ${unit(k.value, "dp")}`;
    case "string":
      return `const val ${id} = ${quote(k.value)}`;
  }
}

function emit(node: Node, depth: number, top: boolean): string[] {
  const pad = "    ".repeat(depth);
  const name = top ? `Os${pascal(node.key)}` : pascal(node.key);
  const out = [`${pad}object ${name} {`];
  for (const child of node.children) {
    if (child.leaf) {
      const line = render(child.key, classify(child.leaf));
      out.push(...line.split("\n").map((l, i) => (i === 0 ? `${pad}    ${l}` : `${pad}${l}`)));
    } else out.push(...emit(child, depth + 1, false));
  }
  out.push(`${pad}}`);
  return out;
}

function fonts(tokens: TokenTree): string[] {
  const face = at(tokens, ["font", "face"]);
  if (!isTree(face)) return [];
  const out = ["object OsFontFace {"];
  for (const [key, f] of Object.entries(face)) {
    if (!isTree(f)) continue;
    const [wMin = 0, wMax = 0] = String(f["weightRange"]).split(/\s+/).map(Number);
    const [dMin = 0, dMax = 0] = String(f["widthRange"]).split(/\s+/).map((s) => Number(s.replace("%", "")));
    out.push(
      `    object ${pascal(key)} {`,
      `        const val name = ${quote(String(f["name"]))}`,
      `        /** res/font resource name of ${String(f["ttf"])}. */`,
      `        const val resource = ${quote(androidResourceName(String(f["ttf"])))}`,
      `        const val weightMin = ${Math.round(wMin)}`,
      `        const val weightMax = ${Math.round(wMax)}`,
      `        const val widthMin = ${float(dMin)}`,
      `        const val widthMax = ${float(dMax)}`,
      "    }",
    );
  }
  out.push("}");
  return out;
}

function types(tokens: TokenTree): string[] {
  const out = ["object OsType {"];
  for (const [name, r] of typeRoles(tokens)) {
    out.push(
      `    val ${ident(camel(name))} = OsTypeRole(`,
      `        family = OsFontFamily.${r.family === "sans" ? "Sans" : "Mono"},`,
      `        size = ${unit(r.size, "sp")},`,
      `        sizeDesktop = ${unit(r.sizeDesktop ?? r.size, "sp")},`,
      `        sizeNarrow = ${unit(r.sizeNarrow ?? r.size, "sp")},`,
      `        weight = ${Math.round(r.weight)},`,
      `        width = ${float(r.width)},`,
      `        lineHeight = ${unit(r.lineHeight, "em")},`,
      `        tracking = ${unit(r.tracking, "em")},`,
      `        uppercase = ${r.uppercase},`,
      "    )",
    );
  }
  out.push("}");
  return out;
}

function elevation(tokens: TokenTree): string[] {
  const group = tokens["elevation"];
  if (!isTree(group)) return [];
  const out = ["object OsElevation {"];
  for (const [name, v] of Object.entries(group)) {
    const layers = parseShadow(String(v)).map(
      (l) => `        OsShadowLayer(${unit(l.x, "dp")}, ${unit(l.y, "dp")}, ${unit(l.blur, "dp")}, ${unit(l.spread, "dp")}, ${colour(l.colour)}),`,
    );
    out.push(`    val ${ident(camel(name))}: List<OsShadowLayer> = listOf(`, ...layers, "    )");
  }
  out.push("}");
  return out;
}

export function toKotlin(tokens: TokenTree): string {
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
    `@file:Suppress("unused", "MagicNumber")`,
    "",
    "package opensquadron.ui.tokens",
    "",
    "import androidx.compose.animation.core.CubicBezierEasing",
    "import androidx.compose.ui.graphics.Color",
    "import androidx.compose.ui.unit.Dp",
    "import androidx.compose.ui.unit.TextUnit",
    "import androidx.compose.ui.unit.dp",
    "import androidx.compose.ui.unit.em",
    "import androidx.compose.ui.unit.sp",
    "",
    "object OsTokens {",
    `    const val name = ${quote(String(tokens["name"]))}`,
    `    const val version = ${Math.round(Number(tokens["version"]))}`,
    "}",
    "",
    "enum class OsFontFamily { Sans, Mono }",
    "",
    "/** One type role: size, weight, width axis (percent), line height (multiple of size), tracking, case. */",
    "data class OsTypeRole(",
    "    val family: OsFontFamily,",
    "    val size: TextUnit,",
    "    val sizeDesktop: TextUnit,",
    "    val sizeNarrow: TextUnit,",
    "    val weight: Int,",
    "    val width: Float,",
    "    val lineHeight: TextUnit,",
    "    val tracking: TextUnit,",
    "    val uppercase: Boolean,",
    ")",
    "",
    "data class OsShadowLayer(val x: Dp, val y: Dp, val blur: Dp, val spread: Dp, val color: Color)",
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
