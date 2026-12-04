/**
 * Browser-safe binary parsing, canonical base64/hex conversion, and exact BigInt decimal helpers.
 * No Node built-ins (`node:*` or `Buffer`) appear in this module.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address, Exact, U64 } from "@opensquadron/contracts";
import { BPS_DENOMINATOR } from "./types.ts";

const U64_PATTERN = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_CHARS[(triple >>> 18) & 0x3f]!;
    out += BASE64_CHARS[(triple >>> 12) & 0x3f]!;
    out += b1 === undefined ? "=" : BASE64_CHARS[(triple >>> 6) & 0x3f]!;
    out += b2 === undefined ? "=" : BASE64_CHARS[triple & 0x3f]!;
  }
  return out;
}

/** Strictly decodes canonical standard base64; throws on whitespace, bad padding, or non-canonical trailing bits. */
export function decodeCanonicalBase64(text: string): Uint8Array {
  if (typeof text !== "string" || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
    throw new Error("Expected canonical base64");
  }
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  if (encodeBase64(out) !== text) {
    throw new Error("Expected canonical base64");
  }
  return out;
}

export function isValidAddress(value: unknown): value is Address {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

export function parseU64(value: unknown, label = "u64"): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > U64_MAX) throw new Error(`Invalid ${label}`);
    return value;
  }
  if (typeof value !== "string" || !U64_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  const n = BigInt(value);
  if (n > U64_MAX) throw new Error(`Invalid ${label}`);
  return n;
}

/** Exact decimal string from raw atomic units via decimal-point placement only (never float). */
export function rawToExact(raw: bigint | U64, decimals: number): Exact {
  const amount = typeof raw === "bigint" ? raw : parseU64(raw, "raw amount");
  if (amount < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error("Invalid raw amount or decimals");
  }
  if (decimals === 0) return amount.toString();
  const digits = amount.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * Exact-in minimum received in raw atomic units using explicit floor rounding (`roundDown`):
 * `floor(quotedOut * (10_000 - slippageBps) / 10_000)`.
 * Rounding down never overstates the guaranteed minimum received to the signer.
 */
export function minimumOutRaw(quotedOut: bigint | U64, slippageBps: number): bigint {
  const quoted = typeof quotedOut === "bigint" ? quotedOut : parseU64(quotedOut, "quotedOut");
  if (quoted < 0n) throw new Error("Negative quoted output amount");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > BPS_DENOMINATOR) {
    throw new Error(`Invalid slippageBps ${String(slippageBps)}`);
  }
  return (quoted * BigInt(BPS_DENOMINATOR - slippageBps)) / BigInt(BPS_DENOMINATOR);
}

/** Integer ceiling division for non-negative numerators and positive denominators (`roundUp`). */
export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new Error("Invalid ceilDiv operands");
  }
  return numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator;
}

/** Short address label matching `@opensquadron/decode` wording and Android `JupiterSwap`. */
export function shortAddress(address: Address): string {
  return address.length > 12 ? `${address.slice(0, 4)}...${address.slice(-4)}` : address;
}

/** Bounds-checked Borsh cursor; u64 values stay in `bigint`, never floating point. */
export class ByteCursor {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  take(length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || length > this.remaining) {
      throw new Error("Truncated instruction data");
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  skip(length: number): void {
    if (!Number.isInteger(length) || length < 0 || length > this.remaining) {
      throw new Error("Truncated instruction data");
    }
    this.offset += length;
  }

  u8(): number {
    if (this.remaining < 1) throw new Error("Truncated instruction data");
    return this.bytes[this.offset++]!;
  }

  bool(): boolean {
    const tag = this.u8();
    if (tag !== 0 && tag !== 1) throw new Error("Invalid bool tag");
    return tag === 1;
  }

  enumTag(variantCount: number): number {
    const tag = this.u8();
    if (tag >= variantCount) throw new Error(`Invalid enum tag ${tag}`);
    return tag;
  }

  u16(): number {
    if (this.remaining < 2) throw new Error("Truncated instruction data");
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }

  u32(): number {
    if (this.remaining < 4) throw new Error("Truncated instruction data");
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  u64(): bigint {
    if (this.remaining < 8) throw new Error("Truncated instruction data");
    const value = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }

  count(minBytesPerItem = 1): number {
    const size = this.u32();
    if (minBytesPerItem <= 0 || size > Math.floor(this.remaining / minBytesPerItem)) {
      throw new Error("Vector length exceeds instruction data");
    }
    return size;
  }

  option<T>(read: () => T): T | null {
    const tag = this.u8();
    if (tag === 0) return null;
    if (tag === 1) return read();
    throw new Error("Invalid option tag");
  }

  end(): void {
    if (this.remaining !== 0) throw new Error("Trailing instruction bytes");
  }
}
