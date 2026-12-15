/**
 * The server secret that seals agent keys at rest. It reaches the server through its environment from
 * the host secret store, and lives in memory as a Node secret `KeyObject`.
 *
 * Sealing: AES-256-GCM under a key derived with HKDF-SHA256 from the server secret and a random salt
 * per record. The additional data binds the ciphertext to its squadron and agent address, so a sealed
 * key cannot be moved to another record.
 */
import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Address } from "@opensquadron/contracts";
import { AgentKeyError } from "./errors.ts";

/** Environment variable holding the server secret: at least 32 random bytes in base64 or hex. */
export const AGENT_KEY_SECRET_ENV = "AGENT_KEY_SECRET";

export const SEAL_ALGORITHM = "A256GCM-HKDF-SHA256";
const INFO = Buffer.from("opensquadron agent key v1");

export interface SealedKey {
  alg: typeof SEAL_ALGORITHM;
  salt: string;
  iv: string;
  ct: string;
  tag: string;
}

function additionalData(multisig: Address, address: Address): Buffer {
  return Buffer.from(`opensquadron.agent-key/v1\n${multisig}\n${address}`);
}

export class ServerSecret {
  readonly #key: KeyObject;

  private constructor(key: KeyObject) {
    this.#key = key;
  }

  /** From raw bytes; the caller keeps and wipes `bytes`. */
  static fromBytes(bytes: Uint8Array): ServerSecret {
    if (bytes.length < 32) throw new AgentKeyError("secretInvalid");
    const copy = Buffer.from(bytes);
    try {
      return new ServerSecret(createSecretKey(copy));
    } finally {
      copy.fill(0);
    }
  }

  /** Hex (64 or more hex digits) or base64 / base64url text that decodes to at least 32 bytes. */
  static fromText(text: string): ServerSecret {
    const t = text.trim();
    let bytes: Buffer;
    if (/^(?:[0-9a-fA-F]{2}){32,}$/.test(t)) bytes = Buffer.from(t, "hex");
    else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) bytes = Buffer.from(t, /[-_]/.test(t) ? "base64url" : "base64");
    else throw new AgentKeyError("secretInvalid");
    try {
      return ServerSecret.fromBytes(bytes);
    } finally {
      bytes.fill(0);
    }
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ServerSecret {
    const value = env[AGENT_KEY_SECRET_ENV];
    if (!value) throw new AgentKeyError("secretMissing");
    return ServerSecret.fromText(value);
  }

  #derive(salt: Buffer): Buffer {
    return Buffer.from(hkdfSync("sha256", this.#key, salt, INFO, 32));
  }

  seal(multisig: Address, address: Address, plaintext: Uint8Array): SealedKey {
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const key = this.#derive(salt);
    try {
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(additionalData(multisig, address));
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return { alg: SEAL_ALGORITHM, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
    } finally {
      key.fill(0);
    }
  }

  /** The plaintext in a fresh buffer the caller wipes. Any failure is `keyUnreadable`. */
  open(multisig: Address, address: Address, sealed: SealedKey): Buffer {
    let key: Buffer | undefined;
    try {
      if (sealed.alg !== SEAL_ALGORITHM) throw new Error("algorithm");
      const salt = Buffer.from(sealed.salt, "base64");
      const iv = Buffer.from(sealed.iv, "base64");
      const tag = Buffer.from(sealed.tag, "base64");
      if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) throw new Error("dimensions");
      key = this.#derive(salt);
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(additionalData(multisig, address));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64")), decipher.final()]);
    } catch {
      throw new AgentKeyError("keyUnreadable");
    } finally {
      key?.fill(0);
    }
  }

  toJSON(): string {
    return "[server secret]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "ServerSecret([server secret])";
  }
}
