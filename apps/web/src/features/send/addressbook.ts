/** Only the caller's active, scoped book may supply a saved label. */
import type { Address, Member } from "@opensquadron/contracts";
import type { Entry } from "../addressbook/book.ts";
import type { Contact } from "./model.ts";

/** The address book first; a member whose key is already listed keeps the book's label. */
export function contactsOf(book: readonly Entry[], members: readonly Member[], self: Address | null): Contact[] {
  const out: Contact[] = book.map((entry) => ({ ...entry, from: "book" }));
  for (const m of members) {
    if (m.key === self || m.label === undefined || out.some((c) => c.address === m.key)) continue;
    out.push({ label: m.label, address: m.key, from: "member" });
  }
  return out;
}
