/**
 * Strict byte reading: every read is bounds-checked, compact-u16 lengths must use their shortest form,
 * Borsh booleans and options accept only 0 and 1, and strings must be valid UTF-8.
 * A failed read refuses with the code the reader was created with.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { refuse } from "./refusal.ts";
import type { TxRefusalCode } from "./refusal.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

export class Reader {
  readonly bytes: Uint8Array;
  readonly code: TxRefusalCode;
  readonly instruction: number | undefined;
  pos: number;

  constructor(bytes: Uint8Array, code: TxRefusalCode, instruction?: number) {
    this.bytes = bytes;
    this.code = code;
    this.instruction = instruction;
    this.pos = 0;
  }

  fail(detail: string): never {
    return refuse(this.code, detail, this.instruction);
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  take(n: number, what: string): Uint8Array {
    if (n < 0 || this.pos + n > this.bytes.length) this.fail(`${what} runs past the end at byte ${this.pos}`);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  u8(what: string): number {
    return this.take(1, what)[0] as number;
  }

  u16(what: string): number {
    const b = this.take(2, what);
    return (b[0] as number) | ((b[1] as number) << 8);
  }

  u32(what: string): number {
    const b = this.take(4, what);
    return ((b[0] as number) | ((b[1] as number) << 8) | ((b[2] as number) << 16)) + (b[3] as number) * 0x1000000;
  }

  u64(what: string): bigint {
    const b = this.take(8, what);
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i] as number);
    return v;
  }

  bool(what: string): boolean {
    const v = this.u8(what);
    if (v > 1) this.fail(`${what} is ${v}, not 0 or 1`);
    return v === 1;
  }

  option<T>(what: string, read: () => T): T | null {
    return this.bool(`${what} tag`) ? read() : null;
  }

  pubkey(what: string): Address {
    return toAddress(this.take(32, what));
  }

  /** Borsh `Vec<u8>`: u32 length, then the bytes. */
  bytesU32(what: string): Uint8Array {
    return this.take(this.u32(`${what} length`), what);
  }

  /** Borsh `String`. */
  string(what: string): string {
    const raw = this.bytesU32(what);
    try {
      return utf8.decode(raw);
    } catch {
      return this.fail(`${what} is not valid UTF-8`);
    }
  }

  /** Borsh `Vec<T>` with a u32 length. */
  vec<T>(what: string, read: (i: number) => T): T[] {
    const n = this.u32(`${what} length`);
    if (n > this.remaining) this.fail(`${what} claims ${n} items with ${this.remaining} bytes left`);
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(read(i));
    return out;
  }

  /** Solana compact-u16 ("shortvec"), shortest form only. */
  compactU16(what: string): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.u8(what);
      value |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) refuse("notCanonical", `${what} uses a longer encoding than needed`, this.instruction);
        if (value > 0xffff) this.fail(`${what} exceeds u16`);
        return value;
      }
    }
    return this.fail(`${what} has more than three length bytes`);
  }

  end(what: string, code: TxRefusalCode = this.code): void {
    if (this.pos !== this.bytes.length) {
      refuse(code, `${this.bytes.length - this.pos} bytes follow ${what}`, this.instruction);
    }
  }
}

export function encodeCompactU16(n: number, out: number[]): void {
  let v = n;
  for (;;) {
    const low = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(low);
      return;
    }
    out.push(low | 0x80);
  }
}

export function toAddress(bytes: Uint8Array): Address {
  return new PublicKey(bytes).toBase58();
}

export function addressBytes(address: Address): Uint8Array {
  return new PublicKey(address).toBytes();
}

/** Returns null when the text is not a 32-byte base58 key. */
export function tryAddressBytes(address: string): Uint8Array | null {
  try {
    const b = new PublicKey(address).toBytes();
    return toAddress(b) === address ? b : null;
  } catch {
    return null;
  }
}

export function u64Le(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + "==";
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + "=";
  }
  return s;
}

/** Standard padded base64 only; the result must re-encode to the same text. Returns null otherwise. */
export function fromBase64(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j++) {
      const c = text[i + j] as string;
      n = (n << 6) | (c === "=" ? 0 : B64.indexOf(c));
    }
    if (o < out.length) out[o++] = (n >> 16) & 0xff;
    if (o < out.length) out[o++] = (n >> 8) & 0xff;
    if (o < out.length) out[o++] = n & 0xff;
  }
  return toBase64(out) === text ? out : null;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function hex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}
