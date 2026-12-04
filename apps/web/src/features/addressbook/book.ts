/**
 * The address book: labels for keys, kept on this device. Pure rules here; storage in store.ts.
 *
 * The saved shape is `[{ "label": string, "address": string }]` under `ADDRESS_BOOK_KEY`, the shape
 * Send already reads for its recipient suggestions. An address has one label and a label names one
 * address, so a label never hides which key a payment goes to.
 */
import type { Address } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";

export const ADDRESS_BOOK_KEY = "opensquadron.addressbook.v1";
export const LABEL_MAX = 32;

export interface Entry {
  label: string;
  address: Address;
}

export type Problem =
  | { kind: "labelEmpty" }
  | { kind: "labelLong" }
  | { kind: "badAddress" }
  /** The address is already saved, under this label. */
  | { kind: "addressTaken"; label: string }
  /** The label already names this other address. */
  | { kind: "labelTaken"; address: Address };

export type Change = { ok: true; entries: Entry[] } | { ok: false; problem: Problem };

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

/** What the saved text holds: null when it cannot be read as a list at all. Rows that are not a label and a key are left out. */
export function parseBook(text: string | null): Entry[] | null {
  if (text === null || text.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: Entry[] = [];
  for (const row of parsed) {
    if (typeof row !== "object" || row === null) continue;
    const { label, address } = row as { label?: unknown; address?: unknown };
    if (typeof label !== "string" || typeof address !== "string") continue;
    const l = clean(label);
    const a = address.trim();
    if (l === "" || l.length > LABEL_MAX || !isAddress(a)) continue;
    if (out.some((e) => e.address === a || same(e.label, l))) continue;
    out.push({ label: l, address: a });
  }
  return sorted(out);
}

export function serializeBook(entries: readonly Entry[]): string {
  return JSON.stringify(entries.map((e) => ({ label: e.label, address: e.address })), null, 2);
}

function check(label: string, address: string): Problem | null {
  const l = clean(label);
  if (l === "") return { kind: "labelEmpty" };
  if (l.length > LABEL_MAX) return { kind: "labelLong" };
  if (!isAddress(address.trim())) return { kind: "badAddress" };
  return null;
}

/** Adds a key under a label. Labels sort by name so a list reads the same wherever it is opened. */
export function addEntry(entries: readonly Entry[], input: { label: string; address: string }): Change {
  const problem = check(input.label, input.address);
  if (problem) return { ok: false, problem };
  const label = clean(input.label);
  const address = input.address.trim();
  const taken = entries.find((e) => e.address === address);
  if (taken) return { ok: false, problem: { kind: "addressTaken", label: taken.label } };
  const named = entries.find((e) => same(e.label, label));
  if (named) return { ok: false, problem: { kind: "labelTaken", address: named.address } };
  return { ok: true, entries: sorted([...entries, { label, address }]) };
}

export function renameEntry(entries: readonly Entry[], address: Address, label: string): Change {
  const l = clean(label);
  if (l === "") return { ok: false, problem: { kind: "labelEmpty" } };
  if (l.length > LABEL_MAX) return { ok: false, problem: { kind: "labelLong" } };
  const named = entries.find((e) => e.address !== address && same(e.label, l));
  if (named) return { ok: false, problem: { kind: "labelTaken", address: named.address } };
  return { ok: true, entries: sorted(entries.map((e) => (e.address === address ? { label: l, address } : e))) };
}

export function removeEntry(entries: readonly Entry[], address: Address): Entry[] {
  return entries.filter((e) => e.address !== address);
}

function sorted(entries: Entry[]): Entry[] {
  return entries.sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }) || (a.address < b.address ? -1 : 1));
}

export interface Merged {
  entries: Entry[];
  added: number;
  /** Rows whose key or label is already in the book, or that are not a label and a key. */
  skipped: number;
}

/** Merges an exported list into the book. What is already saved stays as it is. */
export function mergeBook(entries: readonly Entry[], text: string): Merged | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let current: Entry[] = [...entries];
  let added = 0;
  let skipped = 0;
  for (const row of parsed) {
    const { label, address } = (typeof row === "object" && row !== null ? row : {}) as { label?: unknown; address?: unknown };
    const made = typeof label === "string" && typeof address === "string" ? addEntry(current, { label, address }) : null;
    if (made?.ok) {
      current = made.entries;
      added += 1;
    } else skipped += 1;
  }
  return { entries: current, added, skipped };
}
