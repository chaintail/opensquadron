/**
 * One sealed key file per squadron in a private directory (0700), each file 0600, written atomically.
 * A new key is linked into place only if no key exists for that squadron, so a key that may already be
 * a member on chain is never overwritten.
 */
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Address, UnixMs } from "@opensquadron/contracts";
import { decodeBase58, encodeBase58 } from "../../core/base58.ts";
import { AgentKeyError } from "./errors.ts";
import { SEAL_ALGORITHM } from "./secret.ts";
import type { SealedKey } from "./secret.ts";

export const AGENT_KEY_FILE_FORMAT = "opensquadron.agent-key";

export type AgentKeyOrigin = "generated" | "imported";

export interface StoredAgentKey {
  format: typeof AGENT_KEY_FILE_FORMAT;
  version: 1;
  multisig: Address;
  address: Address;
  paused: boolean;
  origin: AgentKeyOrigin;
  createdAt: UnixMs;
  updatedAt: UnixMs;
  sealed: SealedKey;
}

const b64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const address = z.string().refine(isAddress);
const StoredAgentKeySchema = z.strictObject({
  format: z.literal(AGENT_KEY_FILE_FORMAT),
  version: z.literal(1),
  multisig: address,
  address,
  paused: z.boolean(),
  origin: z.enum(["generated", "imported"]),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  sealed: z.strictObject({ alg: z.literal(SEAL_ALGORITHM), salt: b64, iv: b64, ct: b64, tag: b64 }),
});

/** A canonical base58 encoding of 32 bytes. */
export function isAddress(value: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  try {
    const bytes = decodeBase58(value);
    return bytes.length === 32 && encodeBase58(bytes) === value;
  } catch {
    return false;
  }
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new AgentKeyError("storeUnsafe");
}

export class AgentKeyStore {
  readonly dir: string;

  constructor(dir: string) {
    privateDir(dir);
    this.dir = dir;
  }

  #file(multisig: Address): string {
    if (!isAddress(multisig)) throw new AgentKeyError("squadronInvalid");
    return join(this.dir, `${multisig}.json`);
  }

  read(multisig: Address): StoredAgentKey | null {
    const file = this.#file(multisig);
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new AgentKeyError("storeUnsafe");
    }
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new AgentKeyError("storeUnsafe");
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgentKeyError("recordInvalid");
    }
    const r = StoredAgentKeySchema.safeParse(parsed);
    if (!r.success || r.data.multisig !== multisig) throw new AgentKeyError("recordInvalid");
    return r.data;
  }

  /** Squadrons with a key file, in name order. */
  list(): Address[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter(isAddress)
      .sort();
  }

  /** Writes a new key file; `exists` if the squadron already has one. */
  insert(record: StoredAgentKey): void {
    const file = this.#file(record.multisig);
    const tmp = this.#writeTemp(record);
    try {
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new AgentKeyError("exists");
      throw new AgentKeyError("storeUnsafe");
    } finally {
      unlinkSync(tmp);
    }
    this.#syncDir();
  }

  /** Replaces an existing key file atomically. */
  replace(record: StoredAgentKey): void {
    const file = this.#file(record.multisig);
    if (this.read(record.multisig) === null) throw new AgentKeyError("notFound");
    const tmp = this.#writeTemp(record);
    try {
      renameSync(tmp, file);
    } catch {
      unlinkSync(tmp);
      throw new AgentKeyError("storeUnsafe");
    }
    this.#syncDir();
  }

  #writeTemp(record: StoredAgentKey): string {
    const tmp = join(this.dir, `.${record.multisig}.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return tmp;
  }

  #syncDir(): void {
    const fd = openSync(this.dir, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
