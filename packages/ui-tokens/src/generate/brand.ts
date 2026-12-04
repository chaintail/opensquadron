/**
 * The mark, the signer glyph and the app icon, drawn from the paths and colour roles in tokens.json.
 *
 * Outputs (relative to the package's brand/ folder). The mark and the word mark are Topaz's drawing;
 * their colours are Onyx's ink (`color.text.primary`) of each theme.
 *   mark.svg, mark-night.svg           four darts in ink, day and night
 *   wordmark.svg, wordmark-night.svg   "OPEN" light and "SQUADRON" heavy, outlined, day and night
 *   signer.svg, signer-night.svg       one approval arrowhead in `color.signer.signed`
 *   app-icon.svg             rounded tile, as the browser icon
 *   app-icon-square.svg      full-bleed tile, the source of the store and iOS icons
 *   app-icon-1024.png        full-bleed, no alpha (iOS App Store icon)
 *   app-icon-512.png         full-bleed, no alpha (Solana dApp Store icon)
 *   android/...              adaptive icon: vector foreground, monochrome layer, background colour
 * The icons use `color.brand` of the night palette: Onyx's background with its ink mark.
 */
import { deflateSync, crc32 } from "node:zlib";
import { at, isTree, num, parseColour, parseViewBox, themed, type TokenTree } from "../model.ts";

export type Point = readonly [number, number];

/** Polygons of an `M x y x y ... Z` path (the only form the mark and glyphs use). */
export function polygon(d: string): Point[] {
  const nums = d.replace(/[MZLz]/g, " ").trim().split(/[\s,]+/).map(Number);
  if (nums.length < 6 || nums.length % 2 !== 0 || nums.some((n) => !Number.isFinite(n))) throw new Error(`unsupported path: ${d}`);
  const pts: Point[] = [];
  for (let i = 0; i < nums.length; i += 2) pts.push([nums[i] ?? 0, nums[i + 1] ?? 0]);
  return pts;
}

function str(tokens: TokenTree, path: string[]): string {
  const v = at(tokens, path);
  if (typeof v !== "string") throw new Error(`${path.join(".")} must be a string`);
  return v;
}

function n(tokens: TokenTree, path: string[]): number {
  const v = at(tokens, path);
  if (typeof v !== "number") throw new Error(`${path.join(".")} must be a number`);
  return v;
}

function darts(tokens: TokenTree): string[] {
  const d = at(tokens, ["mark", "darts"]);
  if (!isTree(d)) throw new Error("mark.darts missing");
  return Object.values(d).map(String);
}

function hex6(v: string): string {
  const c = parseColour(v);
  return `#${[c.r, c.g, c.b].map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join("")}`;
}

interface IconGeometry {
  readonly grid: number;
  readonly radius: number;
  readonly inset: number;
  readonly scale: number;
}

function icon(tokens: TokenTree): IconGeometry {
  const grid = n(tokens, ["appIcon", "grid"]);
  const inset = n(tokens, ["appIcon", "markInset"]);
  const [, , vbW] = parseViewBox(str(tokens, ["mark", "viewBox"])) ?? [0, 0, grid, grid];
  return { grid, radius: n(tokens, ["appIcon", "tileRadius"]), inset, scale: (grid - 2 * inset) / vbW };
}

function svg(viewBox: string, width: number, height: number, body: string[]): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${num(width)}" height="${num(height)}">`,
    ...body.map((l) => `  ${l}`),
    "</svg>",
    "",
  ].join("\n");
}

function markGroup(tokens: TokenTree, fill: string, transform?: string): string[] {
  const t = transform ? ` transform="${transform}"` : "";
  return [`<g fill="${hex6(fill)}"${t}>`, ...darts(tokens).map((d) => `  <path d="${d}"/>`), "</g>"];
}

function appIconSvg(tokens: TokenTree, rounded: boolean): string {
  tokens = themed(tokens, "night");
  const g = icon(tokens);
  const tile = str(tokens, ["color", "brand", "tile"]);
  const mark = str(tokens, ["color", "brand", "mark"]);
  const rx = rounded ? ` rx="${num(g.radius)}"` : "";
  return svg(`0 0 ${num(g.grid)} ${num(g.grid)}`, g.grid, g.grid, [
    `<rect width="${num(g.grid)}" height="${num(g.grid)}"${rx} fill="${hex6(tile)}"/>`,
    ...markGroup(tokens, mark, `translate(${num(g.inset)} ${num(g.inset)}) scale(${num(g.scale)})`),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Android adaptive icon: 108 dp canvas, of which the centre 72 dp is shown. The design's 64-unit
// tile maps onto those 72 dp, so the mark keeps the same share of the visible icon.

const ADAPTIVE = 108;
const ADAPTIVE_VISIBLE = 72;

function adaptiveForeground(tokens: TokenTree, fill: string): string {
  const g = icon(tokens);
  const k = ADAPTIVE_VISIBLE / g.grid;
  const offset = (ADAPTIVE - ADAPTIVE_VISIBLE) / 2 + g.inset * k;
  const scale = g.scale * k;
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"`,
    `    android:width="${ADAPTIVE}dp"`,
    `    android:height="${ADAPTIVE}dp"`,
    `    android:viewportWidth="${ADAPTIVE}"`,
    `    android:viewportHeight="${ADAPTIVE}">`,
    `    <group`,
    `        android:translateX="${num(offset)}"`,
    `        android:translateY="${num(offset)}"`,
    `        android:scaleX="${num(scale)}"`,
    `        android:scaleY="${num(scale)}">`,
    ...darts(tokens).map((d) => `        <path android:fillColor="${hex6(fill)}" android:pathData="${d}"/>`),
    `    </group>`,
    `</vector>`,
    "",
  ].join("\n");
}

function adaptiveIcon(): string {
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">`,
    `    <background android:drawable="@color/ic_launcher_background"/>`,
    `    <foreground android:drawable="@drawable/ic_launcher_foreground"/>`,
    `    <monochrome android:drawable="@drawable/ic_launcher_monochrome"/>`,
    `</adaptive-icon>`,
    "",
  ].join("\n");
}

function backgroundColour(tokens: TokenTree): string {
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<resources>`,
    `    <color name="ic_launcher_background">${hex6(str(tokens, ["color", "brand", "tile"]))}</color>`,
    `</resources>`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// PNG: the full-bleed tile rasterised with 4 x 4 supersampling. RGB, 8 bit, no alpha.

function inside(poly: readonly Point[], x: number, y: number): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i] ?? [0, 0];
    const [xj, yj] = poly[j] ?? [0, 0];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** Raw RGB rows (no filter bytes) of the full-bleed icon at `size` px. */
export function rasterIcon(tokens: TokenTree, size: number): Uint8Array {
  const g = icon(tokens);
  const tile = parseColour(str(tokens, ["color", "brand", "tile"]));
  const mark = parseColour(str(tokens, ["color", "brand", "mark"]));
  const k = size / g.grid;
  const polys = darts(tokens).map((d) => polygon(d).map(([x, y]) => [(g.inset + x * g.scale) * k, (g.inset + y * g.scale) * k] as Point));
  const boxes = polys.map((p) => ({
    x0: Math.floor(Math.min(...p.map((q) => q[0]))),
    x1: Math.ceil(Math.max(...p.map((q) => q[0]))),
    y0: Math.floor(Math.min(...p.map((q) => q[1]))),
    y1: Math.ceil(Math.max(...p.map((q) => q[1]))),
  }));
  const out = new Uint8Array(size * size * 3);
  const S = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let cover = 0;
      for (let b = 0; b < polys.length; b++) {
        const box = boxes[b];
        const poly = polys[b];
        if (!box || !poly || px < box.x0 - 1 || px > box.x1 || py < box.y0 - 1 || py > box.y1) continue;
        for (let sy = 0; sy < S; sy++) {
          for (let sx = 0; sx < S; sx++) {
            if (inside(poly, px + (sx + 0.5) / S, py + (sy + 0.5) / S)) cover++;
          }
        }
      }
      const a = Math.min(cover, S * S) / (S * S);
      const o = (py * size + px) * 3;
      out[o] = Math.round(tile.r + (mark.r - tile.r) * a);
      out[o + 1] = Math.round(tile.g + (mark.g - tile.g) * a);
      out[o + 2] = Math.round(tile.b + (mark.b - tile.b) * a);
    }
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Filtered scanlines (filter type 0) as stored inside IDAT before compression. */
export function scanlines(rgb: Uint8Array, size: number): Buffer {
  const rows = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * size * 3, size * 3).copy(rows, y * (size * 3 + 1) + 1);
  }
  return rows;
}

export function png(rgb: Uint8Array, size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(scanlines(rgb, size), { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

export const PNG_SIZES = [1024, 512] as const;

function wordmarkSvg(tokens: TokenTree, fill: string): string {
  const viewBox = str(tokens, ["wordmark", "viewBox"]);
  const [, , w, h] = parseViewBox(viewBox) ?? [0, 0, 1000, 1000];
  // Drawn at the size of the sidebar lockup (type.wordmark), 1000 units to the em.
  const k = n(tokens, ["type", "wordmark", "size"]) / 1000;
  return svg(viewBox, Number((w * k).toFixed(2)), Number((h * k).toFixed(2)), [
    `<g fill="${hex6(fill)}">`,
    `  <path d="${str(tokens, ["wordmark", "open"])}"/>`,
    `  <path d="${str(tokens, ["wordmark", "squadron"])}"/>`,
    "</g>",
  ]);
}

/** Every text brand file, path relative to brand/. */
export function brandTextFiles(tokens: TokenTree): Map<string, string> {
  const files = new Map<string, string>();
  const [, , mw, mh] = parseViewBox(str(tokens, ["mark", "viewBox"])) ?? [0, 0, 64, 64];
  const day = themed(tokens, "day");
  const night = themed(tokens, "night");
  const cell = n(tokens, ["signer", "cell"]);
  const dart = str(tokens, ["signer", "dart"]);
  const h = n(tokens, ["signer", "height"]);
  for (const [suffix, t] of [["", day], ["-night", night]] as const) {
    files.set(`mark${suffix}.svg`, svg(str(tokens, ["mark", "viewBox"]), mw, mh, markGroup(tokens, str(t, ["color", "text", "primary"]))));
    files.set(`wordmark${suffix}.svg`, wordmarkSvg(tokens, str(t, ["color", "text", "primary"])));
    files.set(
      `signer${suffix}.svg`,
      svg(`0 0 ${num(cell)} ${num(h)}`, cell, h, [`<path d="${dart}" fill="${hex6(str(t, ["color", "signer", "signed"]))}"/>`]),
    );
  }
  files.set("app-icon.svg", appIconSvg(tokens, true));
  files.set("app-icon-square.svg", appIconSvg(tokens, false));
  files.set("android/drawable/ic_launcher_foreground.xml", adaptiveForeground(tokens, str(tokens, ["color", "brand", "mark"])));
  files.set("android/drawable/ic_launcher_monochrome.xml", adaptiveForeground(tokens, "#000000"));
  files.set("android/mipmap-anydpi-v26/ic_launcher.xml", adaptiveIcon());
  files.set("android/values/ic_launcher_background.xml", backgroundColour(tokens));
  return files;
}
