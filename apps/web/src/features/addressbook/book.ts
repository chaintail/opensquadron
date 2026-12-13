/** Device-local address labels. Never infer ownership from a label. */
import type { Address } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";

/** Legacy books belonged to the whole browser. Only an explicit preview may read one into the new scope. */
export const ADDRESS_BOOK_KEY = "opensquadron.addressbook.v1";
export const LABEL_MAX = 32;
export const MAX_CONTACTS = 1000;
export const MAX_FILE_BYTES = 512 * 1024;

export function scopedKey(network: string, identity: { mode: "none" } | { mode: "watch" | "wallet"; key: string }): string {
  return `opensquadron.addressbook.v2:${network}:${identity.mode}:${identity.mode === "none" ? "local" : identity.key}`;
}

export interface Entry {
  label: string;
  address: Address;
}

export type Problem =
  | { kind: "labelEmpty" | "labelLong" | "labelHidden" | "badAddress" | "limit" | "missing" }
  | { kind: "addressTaken"; label: string }
  | { kind: "labelTaken"; address: Address };

export type Change = { ok: true; entries: Entry[] } | { ok: false; problem: Problem };

const clean = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();
const folded = (text: string) => clean(text.normalize("NFKC")).toLowerCase();
const order = new Intl.Collator("en", { sensitivity: "base" });
function sorted(entries: Entry[]): Entry[] {
  return entries.sort((a, b) => order.compare(a.label, b.label) || (a.address < b.address ? -1 : a.address === b.address ? 0 : 1));
}

function check(label: string, address: string): Problem | null {
  const name = clean(label);
  if (!name) return { kind: "labelEmpty" };
  if (/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(label)) return { kind: "labelHidden" };
  if ([...name].length > LABEL_MAX) return { kind: "labelLong" };
  if (!isAddress(address.trim()) || address.trim() === "11111111111111111111111111111111") return { kind: "badAddress" };
  return null;
}

export function addEntry(entries: readonly Entry[], input: Entry): Change {
  const problem = check(input.label, input.address);
  if (problem) return { ok: false, problem };
  const label = clean(input.label);
  const address = input.address.trim();
  const taken = entries.find((e) => e.address === address);
  if (taken) return { ok: false, problem: { kind: "addressTaken", label: taken.label } };
  const name = folded(label);
  const named = entries.find((e) => folded(e.label) === name);
  if (named) return { ok: false, problem: { kind: "labelTaken", address: named.address } };
  if (entries.length >= MAX_CONTACTS) return { ok: false, problem: { kind: "limit" } };
  return { ok: true, entries: sorted([...entries, { label, address }]) };
}

export function renameEntry(entries: readonly Entry[], address: Address, label: string): Change {
  const rest = removeEntry(entries, address);
  if (rest.length === entries.length) return { ok: false, problem: { kind: "missing" } };
  return addEntry(rest, { address, label });
}

export function removeEntry(entries: readonly Entry[], address: Address): Entry[] {
  return entries.filter((e) => e.address !== address);
}

export function serializeBook(entries: readonly Entry[]): string {
  return JSON.stringify(entries.map((e) => ({ label: e.label, address: e.address })), null, 2);
}

export interface Merged {
  entries: Entry[];
  added: number;
  skipped: number;
}

/** Strict reads never replace malformed local data. Imports list what would be added and skip conflicts. */
function parse(entries: readonly Entry[], text: string, strict: boolean): Merged | null {
  if (text.length > MAX_FILE_BYTES || new TextEncoder().encode(text).length > MAX_FILE_BYTES) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || rows.length > MAX_CONTACTS) return null;
  const names = new Set(entries.map((e) => folded(e.label)));
  const addresses = new Set(entries.map((e) => e.address));
  const output = [...entries];
  for (const row of rows) {
    if (typeof row !== "object" || !row || Array.isArray(row)) continue;
    const { label, address } = row as Partial<Entry>;
    if (typeof label !== "string" || typeof address !== "string" || check(label, address)) continue;
    const name = clean(label);
    const target = address.trim();
    if (strict && (Object.keys(row).length !== 2 || name !== label || target !== address)) return null;
    const canonical = folded(name);
    if (names.has(canonical) || addresses.has(target)) continue;
    names.add(canonical);
    addresses.add(target);
    output.push({ label: name, address: target });
    if (output.length > MAX_CONTACTS) return null;
  }
  const added = output.length - entries.length;
  const skipped = rows.length - added;
  if (strict && skipped) return null;
  return { entries: sorted(output), added, skipped };
}

export function mergeBook(entries: readonly Entry[], text: string): Merged | null {
  return parse(entries, text, false);
}

/** Compatibility reader for explicit, best-effort preview of pre-scope exports. */
export function parseBook(text: string | null): Entry[] | null {
  if (text === null || !text.trim()) return [];
  return mergeBook([], text)?.entries ?? null;
}

export function storedEntries(text: string | null): Entry[] | null {
  return text === null ? [] : parse([], text, true)?.entries ?? null;
}

export function searchEntries(entries: readonly Entry[], search: string): readonly Entry[] {
  const term = search.trim();
  const name = folded(term);
  return term ? entries.filter((entry) => folded(entry.label).includes(name) || entry.address.includes(term)) : entries;
}
