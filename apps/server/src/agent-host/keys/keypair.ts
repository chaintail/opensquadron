/**
 * Ed25519 agent keys held as Node `KeyObject`s, so the secret never sits in a printable value.
 *
 * Import reads the Solana keypair format: a JSON array of 64 integers (seed, then public key), or the
 * same 64 bytes raw. The public half must match the key derived from the seed.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Address } from "@opensquadron/contracts";
import { encodeBase58 } from "../../core/base58.ts";
import { AgentKeyError } from "./errors.ts";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** An agent key in memory. `seed()` is for sealing only; callers wipe what it returns. */
export class AgentKeypair {
  readonly address: Address;
  readonly #key: KeyObject;

  private constructor(key: KeyObject) {
    this.#key = key;
    const x = createPublicKey(key).export({ format: "jwk" }).x;
    if (typeof x !== "string") throw new AgentKeyError("keyInvalid");
    this.address = encodeBase58(Buffer.from(x, "base64url"));
  }

  static generate(): AgentKeypair {
    return new AgentKeypair(generateKeyPairSync("ed25519").privateKey);
  }

  /** From a 32-byte seed. The caller keeps ownership of `seed` and wipes it. */
  static fromSeed(seed: Uint8Array): AgentKeypair {
    if (seed.length !== 32) throw new AgentKeyError("keyInvalid");
    const der = Buffer.alloc(PKCS8_ED25519_PREFIX.length + 32);
    PKCS8_ED25519_PREFIX.copy(der);
    der.set(seed, PKCS8_ED25519_PREFIX.length);
    try {
      return new AgentKeypair(createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
    } catch {
      throw new AgentKeyError("keyInvalid");
    } finally {
      der.fill(0);
    }
  }

  /** From Solana keypair file bytes. Wipes nothing it does not own; the caller wipes `bytes`. */
  static fromKeypairBytes(bytes: Uint8Array): AgentKeypair {
    const raw = keypairBytes(bytes);
    try {
      const pair = AgentKeypair.fromSeed(raw.subarray(0, 32));
      if (encodeBase58(raw.subarray(32, 64)) !== pair.address) throw new AgentKeyError("keyMismatch");
      return pair;
    } finally {
      raw.fill(0);
    }
  }

  /** The 32-byte seed in a fresh buffer the caller must wipe. */
  seed(): Buffer {
    const der = this.#key.export({ format: "der", type: "pkcs8" });
    try {
      if (der.length !== PKCS8_ED25519_PREFIX.length + 32 || !der.subarray(0, PKCS8_ED25519_PREFIX.length).equals(PKCS8_ED25519_PREFIX)) {
        throw new AgentKeyError("keyInvalid");
      }
      return Buffer.from(der.subarray(PKCS8_ED25519_PREFIX.length));
    } finally {
      der.fill(0);
    }
  }

  sign(message: Uint8Array): Uint8Array {
    return new Uint8Array(edSign(null, message, this.#key));
  }

  toJSON(): { address: Address } {
    return { address: this.address };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `AgentKeypair(${this.address})`;
  }
}

const SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

/**
 * The 64 keypair bytes from a JSON integer array or from raw bytes, in a fresh buffer. Parsed byte by
 * byte without building strings, and never echoed back in an error.
 */
function keypairBytes(input: Uint8Array): Buffer {
  const out = Buffer.alloc(64);
  let first = 0;
  while (first < input.length && SPACE.has(input[first]!)) first++;
  if (input[first] !== 0x5b) {
    if (input.length !== 64) throw new AgentKeyError("keyInvalid");
    out.set(input);
    return out;
  }
  let i = first + 1;
  let n = 0;
  let ok = false;
  for (;;) {
    while (i < input.length && SPACE.has(input[i]!)) i++;
    let value = 0;
    let digits = 0;
    while (i < input.length && input[i]! >= 0x30 && input[i]! <= 0x39 && digits < 4) {
      value = value * 10 + (input[i]! - 0x30);
      digits++;
      i++;
    }
    if (digits === 0 || digits > 3 || value > 255 || n >= 64) break;
    out[n++] = value;
    while (i < input.length && SPACE.has(input[i]!)) i++;
    if (input[i] === 0x2c) {
      i++;
      continue;
    }
    if (input[i] === 0x5d) {
      i++;
      while (i < input.length && SPACE.has(input[i]!)) i++;
      ok = i === input.length && n === 64;
    }
    break;
  }
  if (!ok) {
    out.fill(0);
    throw new AgentKeyError("keyInvalid");
  }
  return out;
}
