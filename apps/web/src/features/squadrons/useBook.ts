import { localRecord } from "../connect/bridge/localRecord.ts";
import { BOOK_KEY, parseBook, serializeBook } from "./book.ts";

const useStoredBook = localRecord(parseBook, serializeBook);

/** The shared address book contains addresses people explicitly save on this device. */
export function useBook() {
  const { value: book, change, persistent } = useStoredBook(BOOK_KEY);
  return { book, change, persistent };
}
