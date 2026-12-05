/**
 * Append-only briefing stores (`FileBriefingStore` and `MemoryBriefingStore`).
 *
 * `FileBriefingStore` writes one private NDJSON file per squadron (`0600` inside a `0700` directory)
 * using `O_APPEND` and `fsyncSync`, validating every entry against `StoredBriefingSchema` on write
 * and read. Server-only: imported only through `@opensquadron/agent/server`.
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  BriefingSchema,
  ExactSchema,
  PerpPositionSchema,
  ProposalStatusSchema,
  ReadingExactSchema,
  U64Schema,
  UnixMsSchema,
  ValuedBalanceSchema,
} from "@opensquadron/contracts";
import type { Address } from "@opensquadron/contracts";
import type { BriefingStore, ListBriefingsOptions, StoredBriefing } from "./types.ts";

export const BaselineProposalStateSchema = z.strictObject({
  index: U64Schema,
  status: ProposalStatusSchema,
  stale: z.boolean(),
});

export const BriefingBaselineSchema = z.strictObject({
  at: UnixMsSchema,
  navUsd: ExactSchema.nullable().optional(),
  prices: z.record(z.string().min(1), ReadingExactSchema).optional(),
  balances: z.array(ValuedBalanceSchema).optional(),
  positions: z.array(PerpPositionSchema).optional(),
  proposals: z.array(BaselineProposalStateSchema).optional(),
});

export const StoredBriefingSchema = z.strictObject({
  briefing: BriefingSchema,
  baseline: BriefingBaselineSchema,
});

function assertMultisigAddress(multisig: Address): Address {
  const parsed = AddressSchema.safeParse(multisig);
  if (!parsed.success) throw new Error(`Invalid multisig address: ${String(multisig)}`);
  try {
    const key = new PublicKey(parsed.data);
    if (key.toBase58() !== parsed.data) throw new Error("Non-canonical address");
  } catch {
    throw new Error(`Invalid multisig address: ${String(multisig)}`);
  }
  return parsed.data;
}

function paginateBriefings(entriesNewestFirst: readonly StoredBriefing[], options: ListBriefingsOptions = {}): StoredBriefing[] {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("limit must be an integer between 1 and 100");
  }
  let start = 0;
  if (options.before !== undefined) {
    const idx = entriesNewestFirst.findIndex((e) => e.briefing.id === options.before);
    if (idx < 0) return [];
    start = idx + 1;
  }
  return entriesNewestFirst.slice(start, start + limit);
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error("The briefing store directory must be a private directory (0700).");
  }
}

/**
 * Append-only NDJSON briefing store: one `0600` file per squadron inside a `0700` directory.
 */
export class FileBriefingStore implements BriefingStore {
  readonly dir: string;

  constructor(dir: string) {
    privateDir(dir);
    this.dir = dir;
  }

  #file(multisig: Address): string {
    return join(this.dir, `${assertMultisigAddress(multisig)}.jsonl`);
  }

  #readAll(multisig: Address): StoredBriefing[] {
    const target = assertMultisigAddress(multisig);
    const file = this.#file(target);
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        throw new Error("The briefing file must be a private regular file (0600).");
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const entries: StoredBriefing[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      if (raw.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`Corrupt JSON at line ${i + 1} of briefing log for ${target}`);
      }
      const entry = StoredBriefingSchema.parse(parsed) as StoredBriefing;
      if (entry.briefing.multisig !== target) {
        throw new Error(`Briefing entry at line ${i + 1} belongs to ${entry.briefing.multisig}, not ${target}`);
      }
      entries.push(entry);
    }
    return entries;
  }

  append(entry: StoredBriefing): void {
    const parsed = StoredBriefingSchema.parse(entry) as StoredBriefing;
    const multisig = assertMultisigAddress(parsed.briefing.multisig);
    const existing = this.#readAll(multisig);
    if (existing.some((e) => e.briefing.id === parsed.briefing.id)) {
      throw new Error(`Duplicate briefing id ${parsed.briefing.id}`);
    }
    const file = this.#file(multisig);
    const line = `${JSON.stringify(parsed)}\n`;
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        throw new Error("The briefing file must be a private regular file (0600).");
      }
      writeSync(fd, line, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  list(multisig: Address, options: ListBriefingsOptions = {}): StoredBriefing[] {
    const entries = this.#readAll(multisig).reverse();
    return paginateBriefings(entries, options);
  }

  latest(multisig: Address): StoredBriefing | null {
    const entries = this.#readAll(multisig);
    return entries.length > 0 ? entries[entries.length - 1]! : null;
  }

  get(multisig: Address, id: string): StoredBriefing | null {
    if (id.length === 0 || id.length > 128) return null;
    const entries = this.#readAll(multisig);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.briefing.id === id) return entries[i]!;
    }
    return null;
  }
}

/** In-memory append-only briefing store for offline tests. */
export class MemoryBriefingStore implements BriefingStore {
  readonly #byMultisig = new Map<Address, StoredBriefing[]>();

  append(entry: StoredBriefing): void {
    const parsed = StoredBriefingSchema.parse(entry) as StoredBriefing;
    const multisig = assertMultisigAddress(parsed.briefing.multisig);
    const list = this.#byMultisig.get(multisig) ?? [];
    if (list.some((e) => e.briefing.id === parsed.briefing.id)) {
      throw new Error(`Duplicate briefing id ${parsed.briefing.id}`);
    }
    list.push(structuredClone(parsed));
    this.#byMultisig.set(multisig, list);
  }

  list(multisig: Address, options: ListBriefingsOptions = {}): StoredBriefing[] {
    const list = this.#byMultisig.get(assertMultisigAddress(multisig)) ?? [];
    return structuredClone(paginateBriefings([...list].reverse(), options));
  }

  latest(multisig: Address): StoredBriefing | null {
    const list = this.#byMultisig.get(assertMultisigAddress(multisig)) ?? [];
    return list.length > 0 ? structuredClone(list[list.length - 1]!) : null;
  }

  get(multisig: Address, id: string): StoredBriefing | null {
    if (id.length === 0 || id.length > 128) return null;
    const list = this.#byMultisig.get(assertMultisigAddress(multisig)) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.briefing.id === id) return structuredClone(list[i]!);
    }
    return null;
  }
}
