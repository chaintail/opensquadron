/**
 * Where each generated file lives, and the one function that produces every byte of it.
 * The build writes these files; `--check` and the tests compare against them.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { toCss } from "./generate/css.ts";
import { toKotlin } from "./generate/kotlin.ts";
import { toSwift } from "./generate/swift.ts";
import { PNG_SIZES, brandTextFiles, png, rasterIcon } from "./generate/brand.ts";
import { fillProfile } from "./generate/profile.ts";
import type { TokenTree } from "./model.ts";

export const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const PROFILE_PATH = fileURLToPath(new URL("../../../docs/design/profile/DESIGN-PROFILE.md", import.meta.url));

export function readTokens(): TokenTree {
  return JSON.parse(readFileSync(`${PACKAGE_ROOT}tokens.json`, "utf8")) as TokenTree;
}

/** The three token outputs of `npm run build`, keyed by path relative to the package. */
export function tokenOutputs(tokens: TokenTree): Map<string, string> {
  return new Map([
    ["out/tokens.css", toCss(tokens)],
    ["out/Tokens.kt", toKotlin(tokens)],
    ["out/Tokens.swift", toSwift(tokens)],
  ]);
}

/** Brand files keyed by path relative to the package. PNGs are binary. */
export function brandOutputs(tokens: TokenTree): Map<string, string | Buffer> {
  const out = new Map<string, string | Buffer>();
  for (const [path, text] of brandTextFiles(tokens)) out.set(`brand/${path}`, text);
  for (const size of PNG_SIZES) out.set(`brand/app-icon-${size}.png`, png(rasterIcon(tokens, size), size));
  return out;
}

export function profileText(tokens: TokenTree, current: string): string {
  return fillProfile(current, tokens);
}

/** Concatenated IDAT payload, inflated. */
export function pngPixels(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let o = 8;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString("ascii", o + 4, o + 8);
    if (type === "IDAT") parts.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  return inflateSync(Buffer.concat(parts));
}

export function sameOutput(a: string | Buffer, b: Buffer): boolean {
  if (typeof a === "string") return b.toString("utf8") === a;
  return b.subarray(0, 33).equals(a.subarray(0, 33)) && pngPixels(b).equals(pngPixels(a));
}
