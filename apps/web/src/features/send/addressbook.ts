/** Read the same labels and duplicate handling as the address book itself. */
import type { Address, Member } from "@opensquadron/contracts";
import { ADDRESS_BOOK_KEY, parseBook } from "../addressbook/book.ts";
import type { Contact } from "./model.ts";

export { ADDRESS_BOOK_KEY };

export function readAddressBook(storage: Pick<Storage, "getItem"> | null = safeStorage()): Contact[] {
  if (!storage) return [];
  try {
    const entries = parseBook(storage.getItem(ADDRESS_BOOK_KEY)) ?? [];
    return entries.map(entry => ({ ...entry, from: "book" }));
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
