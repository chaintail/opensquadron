/** Local-only decoding for pasted data, files and a future wallet bridge. */
import { VersionedMessage, VersionedTransaction } from "@solana/web3.js";
import { PACKET_DATA_SIZE } from "@opensquadron/txcheck";
import { decodeBase58 } from "../../app/address.ts";

export const MAX_PASTE_CHARS = 4096;
export type Format = "base58" | "base64";

interface Wire {
  bytes: Uint8Array;
  message: VersionedMessage;
  envelope: "transaction" | "message";
  signatures: number;
}
export type Pasted =
  | { kind: "empty" }
  | { kind: "bad"; reason?: "large" | "ambiguous" }
  | ({ kind: "ok"; format: Format } & Wire);

function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 === 1) return null;
  try {
    const raw = atob(text);
    const canonical = btoa(raw);
    if (canonical !== text && canonical.replace(/=+$/, "") !== text) return null;
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Bound all shortvec lengths before asking web3.js to allocate or iterate over a vector. */
function frame(bytes: Uint8Array, transaction: boolean): boolean {
  let cursor = 0;
  const take = (count: number) => {
    if (cursor + count > bytes.length) throw new Error("Truncated transaction");
    const start = cursor;
    cursor += count;
    return bytes.subarray(start, cursor);
  };
  const byte = () => take(1)[0]!;
  const length = () => {
    let n = 0;
    for (let shift = 0; shift <= 14; shift += 7) {
      const b = byte();
      if ((shift > 0 && b === 0) || (shift === 14 && b > 3)) throw new Error("Noncanonical length");
      n |= (b & 127) << shift;
      if (b < 128) return n;
    }
    throw new Error("Bad vector length");
  };
  const signatures = transaction ? length() : 0;
  take(signatures * 64);
  const prefix = byte();
  if (prefix > 128) return false;
  const versioned = prefix === 128;
  const signers = versioned ? byte() : prefix;
  const readonlySigners = byte();
  const readonlyOthers = byte();
  const keys = length();
  if ((transaction && signatures !== signers) || !signers || signers > keys || readonlySigners >= signers || readonlyOthers > keys - signers) return false;
  take(32 * keys + 32);
  const count = length();
  let lastAccount = -1;
  for (let i = 0; i < count; i++) {
    const program = byte();
    if (!program || program >= keys) return false;
    for (const index of take(length())) lastAccount = Math.max(index, lastAccount);
    take(length());
  }
  let loaded = 0;
  if (versioned) {
    const tables = length();
    for (let i = 0; i < tables; i++) {
      take(32);
      loaded += take(length()).length + take(length()).length;
    }
  }
  return cursor === bytes.length && keys + loaded <= 256 && lastAccount < keys + loaded;
}

/** A full transaction or a bare message, never ambiguous. Existing signatures confer no permission. */
export function readWire(input: Uint8Array): Wire | null {
  if (!input.length || input.length > PACKET_DATA_SIZE) return null;
  const bytes = Uint8Array.from(input);
  const forms: Wire[] = [];
  for (const transaction of [true, false]) {
    try {
      if (!frame(bytes, transaction)) continue;
      const tx = transaction ? VersionedTransaction.deserialize(bytes) : null;
      const message = tx?.message ?? VersionedMessage.deserialize(bytes);
      if (!same((tx ?? message).serialize(), bytes)) continue;
      const keys = message.staticAccountKeys.map((k) => k.toBase58());
      if (new Set(keys).size !== keys.length) continue;
      forms.push({ bytes, message, envelope: tx ? "transaction" : "message",
        signatures: tx?.signatures.filter((s) => s.some((b) => b !== 0)).length ?? 0 });
    } catch {
      // An invalid frame cannot be repaired by the SDK or partially consumed.
    }
  }
  return forms.length === 1 ? forms[0]! : null;
}

export function messageOf(bytes: Uint8Array): VersionedMessage | null {
  return readWire(bytes)?.message ?? null;
}

export function readPasted(text: string): Pasted {
  if (text.length > MAX_PASTE_CHARS) return { kind: "bad", reason: "large" };
  const t = text.replace(/[ \t\r\n]+/g, "");
  if (t === "") return { kind: "empty" };
  // At most ceil(1232 * log(256) / log(58)) base58 characters. Bound quadratic decoding.
  if (t.length > 1683) return { kind: "bad", reason: "large" };
  const valid: (Wire & { format: Format })[] = [];
  let large = false;
  for (const format of ["base58", "base64"] as const) {
    const bytes = format === "base58" ? decodeBase58(t) : fromBase64(t);
    if (!bytes) continue;
    if (bytes.length > PACKET_DATA_SIZE) large = true;
    const wire = readWire(bytes);
    if (wire) valid.push({ format, ...wire });
  }
  if (valid.length > 1) return { kind: "bad", reason: "ambiguous" };
  if (valid[0]) return { kind: "ok", ...valid[0] };
  return large ? { kind: "bad", reason: "large" } : { kind: "bad" };
}

/** Files stay local. A raw wire file becomes canonical base64 for the same visible review. */
export async function readTransactionFile(file: Pick<File, "size" | "arrayBuffer">): Promise<string> {
  if (file.size > MAX_PASTE_CHARS) throw new Error("The file is too large. Choose one Solana transaction.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (readWire(bytes)) return btoa(String.fromCharCode(...bytes));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Choose a transaction in base58, base64 or binary format.");
  }
}
