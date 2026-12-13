import { addSquadron, archiveSquadron, parseBook, renameSquadron, type Book } from "./book.ts";

export interface EarlierSquadron { multisig: string; name: string | undefined; archived: boolean }

/** Read a previous device list only for review. A remembered selection or an
 * old transaction signature alone cannot place an address in another network. */
export function earlierSquadrons(raw: string | null): EarlierSquadron[] {
  if (!raw) return [];
  try {
    const version: unknown = JSON.parse(raw)?.version;
    if (version !== undefined && version !== 1) return [];
  } catch { return []; }
  const book = parseBook(raw);
  const addresses = new Set([...book.added, ...book.archived, ...Object.keys(book.names)]);
  const archived = new Set(book.archived);
  return [...addresses].map(multisig => {
    const label = book.names[multisig];
    const name = label && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(label) ? label : undefined;
    return { multisig, name, archived: archived.has(multisig) };
  });
}

export function eligibleEarlier(book: Book, multisig: string) {
  return !book.added.includes(multisig) && !book.archived.includes(multisig)
    && !book.names[multisig] && !book.pending?.[multisig];
}

/** Called only after the user reviews this individual account on the target
 * network. Existing names, current address and confirmation state always win. */
export function copyEarlier(book: Book, entry: EarlierSquadron): Book {
  const { multisig, archived, name } = entry;
  if (!eligibleEarlier(book, multisig)) return book;
  let updated = addSquadron(book, multisig);
  if (name) updated = renameSquadron(updated, multisig, name);
  return archived ? archiveSquadron(updated, multisig) : updated;
}
