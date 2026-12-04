import { Buffer as BrowserBuffer } from 'buffer/index.js';

// Browser-compatible Buffer implementation; no Node global or bundler polyfill is required.
export const Buffer = BrowserBuffer as unknown as typeof globalThis.Buffer;

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Decodes canonical base64 only; rejects non-canonical padding, whitespace or invalid characters. */
export function decodeBase64Strict(value: string): Uint8Array | null {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return null;
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const U128_MAX = (1n << 128n) - 1n;

export function writeU32LE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw new RangeError('Value out of u32 range');
  const out = new Uint8Array(4);
  viewOf(out).setUint32(0, value, true);
  return out;
}

export function writeU64LE(value: bigint): Uint8Array {
  if (value < 0n || value > U64_MAX) throw new RangeError('Value out of u64 range');
  const out = new Uint8Array(8);
  viewOf(out).setBigUint64(0, value, true);
  return out;
}

export function writeU128LE(value: bigint): Uint8Array {
  if (value < 0n || value > U128_MAX) throw new RangeError('Value out of u128 range');
  const out = new Uint8Array(16);
  const view = viewOf(out);
  view.setBigUint64(0, value & U64_MAX, true);
  view.setBigUint64(8, value >> 64n, true);
  return out;
}

export function readU64LE(bytes: Uint8Array, offset: number): bigint {
  return viewOf(bytes).getBigUint64(offset, true);
}

export function readI64LE(bytes: Uint8Array, offset: number): bigint {
  return viewOf(bytes).getBigInt64(offset, true);
}

export function readU128LE(bytes: Uint8Array, offset: number): bigint {
  const view = viewOf(bytes);
  return view.getBigUint64(offset, true) | (view.getBigUint64(offset + 8, true) << 64n);
}

/** Reads a 7-byte little-endian signed two's-complement integer (Phoenix SignedQuoteLotsI56). */
export function readI56LE(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 0; i < 7; i++) {
    value |= BigInt(bytes[offset + i]!) << (8n * BigInt(i));
  }
  if ((bytes[offset + 6]! & 0x80) !== 0) {
    value |= -1n << 56n;
  }
  return value;
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
