/**
 * Labels for recipients: the local address book, then the squadron's own members.
 *
 * The address book is owned by WEB-22 (`features/addressbook`). Until it lands this reads the list
 * it is expected to keep in local storage, `[{ "label": string, "address": string }]` under the key
 * below; the key and shape are unchecked against that task (change request). Nothing is written here.
 */
import type { Address, Member } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";
import type { Contact } from "./model.ts";

export const ADDRESS_BOOK_KEY = "opensquadron.addressbook.v1";

export function readAddressBook(storage: Pick<Storage, "getItem"> | null = safeStorage()): Contact[] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(ADDRESS_BOOK_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const out: Contact[] = [];
    for (const row of parsed) {
      if (typeof row !== "object" || row === null) continue;
      const { label, address } = row as { label?: unknown; address?: unknown };
      if (typeof label === "string" && label.trim() !== "" && typeof address === "string" && isAddress(address)) {
        out.push({ label: label.trim(), address, from: "book" });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The address book first; a member whose key is already listed keeps the book's label. */
export function contactsOf(book: readonly Contact[], members: readonly Member[], self: Address | null): Contact[] {
  const out = [...book];
  for (const m of members) {
    if (m.key === self || m.label === undefined || out.some((c) => c.address === m.key)) continue;
    out.push({ label: m.label, address: m.key, from: "member" });
  }
  return out;
}
