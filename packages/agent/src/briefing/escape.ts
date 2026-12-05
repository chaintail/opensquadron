/**
 * Escaping for all outside text entering a briefing: token symbols, memos, vault names, error text,
 * and model-generated summaries. No outside string passes through unescaped.
 */
import type { AssetRef } from "@opensquadron/contracts";
import { assetKey } from "../tools/index.ts";

const DEFAULT_MAX_LENGTH = 160;
const SYMBOL_MAX_LENGTH = 32;
const SUMMARY_MAX_LENGTH = 320;

const VERIFIED_SYMBOLS = new Set<string>(["SOL", "USDC", "BTC", "ETH"]);

const ESCAPED_ENTITY_PREFIX = /^&(?:amp|lt|gt|quot|#39);/;

function isSpoofOrControlCode(code: number): boolean {
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code === 0x061c) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x2028 && code <= 0x202e) return true;
  if (code === 0x2060) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return false;
}

function tokenizeEscaped(value: string): string[] {
  const pieces: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\r") {
      pieces.push("\\r");
    } else if (ch === "\n") {
      pieces.push("\\n");
    } else if (ch === "\t") {
      pieces.push("\\t");
    } else if (ch === "\u00b7" || ch === "\u2022") {
      pieces.push(" ");
    } else if (ch === "&") {
      const match = ESCAPED_ENTITY_PREFIX.exec(value.slice(i));
      if (match) {
        pieces.push(match[0]);
        i += match[0].length - 1;
      } else {
        pieces.push("&amp;");
      }
    } else if (ch === "<") {
      pieces.push("&lt;");
    } else if (ch === ">") {
      pieces.push("&gt;");
    } else if (ch === '"') {
      pieces.push("&quot;");
    } else if (ch === "'") {
      pieces.push("&#39;");
    } else {
      const code = ch.charCodeAt(0);
      if (isSpoofOrControlCode(code)) {
        pieces.push(`\\u${code.toString(16).padStart(4, "0")}`);
      } else {
        pieces.push(ch);
      }
    }
  }
  return pieces;
}

function shortenAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 4)}\u2026${address.slice(-4)}` : address;
}

/**
 * Escapes outside text so it cannot forge lines or headings, inject HTML/markup, emit terminal
 * escape sequences, spoof right-to-left numbers, or insert separator dots.
 *
 * Idempotent on already-escaped text and never truncates through the middle of an escape entity.
 */
export function escapeOutsideText(value: string, maxLength = DEFAULT_MAX_LENGTH): string {
  const limit = Math.max(1, maxLength);
  const pieces = tokenizeEscaped(value);
  const full = pieces.join("").trim();
  if (full.length <= limit) return full;
  if (limit === 1) return "\u2026";

  // Trim leading whitespace tokens then assemble whole escaped pieces within `limit - 1`.
  let start = 0;
  while (start < pieces.length && pieces[start] === " ") start++;
  let out = "";
  for (let i = start; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (out.length + piece.length > limit - 1) break;
    out += piece;
  }
  return `${out.trimEnd()}\u2026`;
}

/** Returns an `AssetRef` whose optional symbol is strictly escaped. */
export function sanitizeAssetRef(asset: AssetRef): AssetRef {
  if (asset.symbol === undefined) return { mint: asset.mint, decimals: asset.decimals };
  const escaped = escapeOutsideText(asset.symbol, SYMBOL_MAX_LENGTH);
  return escaped.length > 0
    ? { mint: asset.mint, symbol: escaped, decimals: asset.decimals }
    : { mint: asset.mint, decimals: asset.decimals };
}

/**
 * Safe display label for an asset. Verified mints show their canonical symbol; unverified mints escape
 * their symbol and qualify it with a shortened mint if the symbol mimics a verified ticker.
 */
export function safeAssetLabel(asset: AssetRef): string {
  const verified = assetKey(asset.mint);
  if (verified !== asset.mint) return verified;
  if (asset.symbol !== undefined) {
    const escaped = escapeOutsideText(asset.symbol, SYMBOL_MAX_LENGTH);
    if (escaped.length > 0) {
      if (VERIFIED_SYMBOLS.has(escaped.toUpperCase())) {
        return `${escaped} (${shortenAddress(asset.mint)})`;
      }
      return escaped;
    }
  }
  return shortenAddress(asset.mint);
}

/** Escapes an optional proposal memo. Returns `undefined` when absent or empty after escaping. */
export function safeMemo(memo: string | undefined): string | undefined {
  if (memo === undefined) return undefined;
  const escaped = escapeOutsideText(memo, DEFAULT_MAX_LENGTH);
  return escaped.length > 0 ? escaped : undefined;
}

/**
 * Sanitizes model-written summary text into bounded plain text without control codes, bidi overrides,
 * HTML tags, or separator dots.
 */
export function sanitizeSummaryText(text: string): string {
  const collapsed = text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return escapeOutsideText(collapsed, SUMMARY_MAX_LENGTH);
}
