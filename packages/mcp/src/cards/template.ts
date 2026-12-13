/**
 * Assembles one card template: a single HTML file with the design tokens, the fonts, the card sheet and the
 * card script inlined. Nothing is fetched when it opens. Node only; the `./server` export carries it.
 *
 * Fonts: only the faces the card sets text in are inlined (`usedFaces`), each from the card subset in
 * `fonts/` (Basic Latin, Latin-1 and a few marks; `fonts/subset.py` cuts them from the ui-tokens fonts).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WORDING } from "@opensquadron/decode";
import { CARD_MAX_BYTES } from "@opensquadron/contracts/agentic";
import type { CardId } from "@opensquadron/contracts/agentic";
import { CARD_CSS } from "./styles.ts";

/** Inlined fonts may take up to this many bytes (base64 included); the rest of a template up to `CARD_REST_MAX_BYTES`. */
export const CARD_FONT_MAX_BYTES = 155_000;
export const CARD_REST_MAX_BYTES = 100_000;
export { CARD_MAX_BYTES };

interface Block {
  prelude: string;
  body: string;
}

/** Top-level `prelude { body }` blocks of a stylesheet without nested blocks. */
function blocks(css: string): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    const prelude = css.slice(i, open).replace(/\/\*[\s\S]*?\*\//g, "").trim();
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth += 1;
      else if (css[j] === "}") depth -= 1;
      j += 1;
    }
    out.push({ prelude, body: css.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}

const REF = /--[A-Za-z0-9-]+/g;
const CLASS_REF = /\.([A-Za-z][\w-]*)/g;

/**
 * The tokens the card uses and nothing else: custom properties reached from the card sheet, the card script
 * (which reads a few by name) and the type classes the card uses, followed through their own references.
 * A new palette changes values in `tokens.css`, never this list.
 */
export function pruneTokens(tokensCss: string, usedText: string): string {
  // The host supplies the theme. Keep the explicit token selectors and
  // avoid flattening a nested system preference into bare declarations.
  const all = blocks(tokensCss).filter(b => !b.prelude.startsWith("@media (prefers-color-scheme:"));
  const classes = new Set([...usedText.matchAll(/type-[a-z0-9-]+/g)].map((m) => m[0]));
  const wanted = new Set<string>([...usedText.matchAll(REF)].map((m) => m[0]));
  const keptClasses = all.filter((b) => b.prelude.startsWith(".") && [...b.prelude.matchAll(CLASS_REF)].every((m) => classes.has(m[1]!)));
  for (const b of keptClasses) for (const m of b.body.matchAll(REF)) wanted.add(m[0]);
  const decls = (body: string): { name: string; text: string }[] =>
    body
      .split(/;\s*(?:\n|$)/)
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => ({ name: d.startsWith("--") ? d.slice(0, d.indexOf(":")).trim() : "", text: d }));
  // Follow references between custom properties until nothing new is wanted.
  for (let grew = true; grew; ) {
    grew = false;
    for (const b of all) {
      if (b.prelude.startsWith("@") || b.prelude.startsWith(".")) continue;
      for (const d of decls(b.body)) {
        if (d.name && wanted.has(d.name)) for (const m of d.text.matchAll(REF)) if (!wanted.has(m[0]) && m[0] !== d.name) (wanted.add(m[0]), (grew = true));
      }
    }
  }
  const out: string[] = [];
  for (const b of all) {
    if (b.prelude.startsWith("@font-face")) out.push(`${b.prelude}{${b.body.replace(/\s+/g, " ").trim()}}`);
    else if (b.prelude.startsWith(".")) {
      if (keptClasses.includes(b)) out.push(`${b.prelude}{${b.body.replace(/\s+/g, " ").trim()}}`);
    } else {
      const kept = decls(b.body).filter((d) => d.name === "color-scheme" || d.text.startsWith("color-scheme") || (d.name && wanted.has(d.name)));
      if (kept.length) out.push(`${b.prelude}{${kept.map((d) => d.text).join(";")}}`);
    }
  }
  return out.join("\n");
}

function tokensCssFile(): string {
  return fileURLToPath(import.meta.resolve("@opensquadron/ui-tokens/tokens.css"));
}

/** Custom property values of the non-class, non-at blocks; the first declaration of a name wins (`:root`). */
function customProps(css: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const b of blocks(css)) {
    if (b.prelude.startsWith("@") || b.prelude.startsWith(".")) continue;
    for (const d of b.body.split(";")) {
      const i = d.indexOf(":");
      const name = d.slice(0, i).trim();
      if (i > 0 && name.startsWith("--") && !props.has(name)) props.set(name, d.slice(i + 1).trim());
    }
  }
  return props;
}

/** A value with its `var(--x[, fallback])` references replaced, innermost first. */
function resolveVars(value: string, props: Map<string, string>): string {
  let v = value;
  for (let n = 0; n < 16 && v.includes("var("); n += 1) {
    v = v.replace(/var\(\s*(--[A-Za-z0-9-]+)\s*(?:,\s*([^()]*))?\)/g, (_m, name: string, fallback?: string) => props.get(name) ?? fallback?.trim() ?? "");
  }
  return v.trim();
}

const decl = (body: string, prop: string): string | undefined => new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`).exec(body)?.[1];
const firstFamily = (stack: string): string => (/^\s*"([^"]+)"/.exec(stack)?.[1] ?? stack.split(",")[0]!).trim();

/**
 * The faces (`family weight`) the card sets text in: the base family of the card sheet at 400, every kept type
 * class at its family and weight, and every card sheet block that names a family or a weight (the base family
 * where it names only a weight). Values are read through the pruned token variables.
 */
export function usedFaces(prunedTokens: string, cardCss: string): Set<string> {
  const props = customProps(`${prunedTokens}\n${cardCss}`);
  const faces = new Set<string>();
  const base = firstFamily(resolveVars(decl(/html\{([^}]*)\}/.exec(cardCss)?.[1] ?? "", "font-family") ?? "var(--font-sans)", props));
  faces.add(`${base} 400`);
  const add = (body: string): void => {
    const family = decl(body, "font-family");
    const weight = decl(body, "font-weight");
    if (family === undefined && weight === undefined) return;
    if (family !== undefined && /^\s*inherit\s*$/.test(family)) return;
    faces.add(`${family === undefined ? base : firstFamily(resolveVars(family, props))} ${weight === undefined ? "400" : resolveVars(weight, props)}`);
  };
  for (const b of blocks(prunedTokens)) if (b.prelude.startsWith(".")) add(b.body);
  for (const m of cardCss.matchAll(/\{([^{}]*)\}/g)) add(m[1]!);
  return faces;
}

const FONT_DIR = new URL("./fonts/", import.meta.url);

/**
 * `@font-face` rules kept only for the faces the card uses, their urls replaced by the card subset of the font
 * file, as a data URI. A used face without a subset in `fonts/` is an error: run `fonts/subset.py`.
 */
function inlineFonts(css: string, used: Set<string>): { css: string; fontBytes: number; faces: string[] } {
  let fontBytes = 0;
  const faces: string[] = [];
  const out = css
    .split("\n")
    .filter((line) => {
      if (!line.startsWith("@font-face")) return true;
      const family = firstFamily(decl(line, "font-family") ?? "");
      const [lo, hi = lo] = (decl(line, "font-weight") ?? "400").trim().split(/\s+/).map(Number);
      return [...used].some((f) => {
        const i = f.lastIndexOf(" ");
        const w = Number(f.slice(i + 1));
        return f.slice(0, i) === family && w >= lo! && w <= hi!;
      });
    })
    .join("\n")
    .replace(/url\("\.\.\/fonts\/([A-Za-z0-9.-]+\.woff2)"\)/g, (_m, name: string) => {
      const path = new URL(name, FONT_DIR);
      if (!existsSync(path)) throw new Error(`card font ${name} has no subset in packages/mcp/src/cards/fonts: run fonts/subset.py`);
      const data = readFileSync(path).toString("base64");
      fontBytes += data.length;
      faces.push(name.replace(/\.woff2$/, ""));
      return `url("data:font/woff2;base64,${data}")`;
    });
  return { css: out, fontBytes, faces };
}

const CLIENT = readFileSync(new URL("./client.generated.js", import.meta.url), "utf8");

export interface Template {
  html: string;
  bytes: number;
  fontBytes: number;
  restBytes: number;
  /** The font files inlined (card subsets), without extension. */
  faces: string[];
}

/** Characters that could end a script element early or break out of JSON in markup. */
function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
    .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
}

export function buildTemplate(id: CardId): Template {
  const file = tokensCssFile();
  const raw = readFileSync(file, "utf8");
  const script = `const CARD_KIND=${safeJson(id)};const WORDING_TABLE=${safeJson(WORDING)};\n${CLIENT}`;
  const pruned = pruneTokens(raw, `${CARD_CSS}\n${script}`);
  const { css: tokens, fontBytes, faces } = inlineFonts(pruned, usedFaces(pruned, CARD_CSS));
  const sheet = `${tokens}\n${CARD_CSS.trim()}`;
  const html = `<!doctype html>\n<html lang="en" data-theme="day">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>OpenSquadron</title>\n<style>${sheet}</style>\n</head>\n<body>\n<div id="card"></div>\n<script>${script}</script>\n</body>\n</html>\n`;
  const bytes = Buffer.byteLength(html);
  return { html, bytes, fontBytes, restBytes: bytes - fontBytes, faces };
}
