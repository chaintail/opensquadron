/**
 * Reads pasted text as a Solana transaction: base58 or base64, a signed or unsigned transaction or
 * a bare message, legacy or v0. Pure: no network, no React. A candidate counts only when it
 * serialises back to the very bytes that were pasted, so text that is not a transaction does not
 * pass as one by accident.
 */
import { VersionedMessage, VersionedTransaction } from "@solana/web3.js";
import { decodeBase58 } from "../../app/address.ts";

export type Format = "base58" | "base64";

export type Pasted =
  | { kind: "empty" }
  | { kind: "bad" }
  | { kind: "ok"; format: Format; bytes: Uint8Array; message: VersionedMessage };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function fromBase64(text: string): Uint8Array | null {
  if (text.length % 4 === 1 || !BASE64.test(text)) return null;
  try {
    const raw = atob(text);
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The message inside bytes that are a transaction or a bare message, or null. */
export function messageOf(bytes: Uint8Array): VersionedMessage | null {
  try {
    const tx = VersionedTransaction.deserialize(bytes);
    if (same(tx.serialize(), bytes)) return tx.message;
  } catch {
    // Not a transaction; it may still be a bare message.
  }
  try {
    const message = VersionedMessage.deserialize(bytes);
    if (same(message.serialize(), bytes)) return message;
  } catch {
    // Not a message either.
  }
  return null;
}

export function readPasted(text: string): Pasted {
  const t = text.replace(/\s+/g, "");
  if (t === "") return { kind: "empty" };
  const candidates: [Format, () => Uint8Array | null][] = [];
  // `+`, `/` and `=` are not base58 characters, so they settle the format.
  if (/[+/=]/.test(t)) candidates.push(["base64", () => fromBase64(t)]);
  else candidates.push(["base58", () => decodeBase58(t)], ["base64", () => fromBase64(t)]);
  for (const [format, decode] of candidates) {
    const bytes = decode();
    if (!bytes || bytes.length === 0) continue;
    const message = messageOf(bytes);
    if (message) return { kind: "ok", format, bytes, message };
  }
  return { kind: "bad" };
}
