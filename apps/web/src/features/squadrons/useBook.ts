import { useSettings } from "../../app/SettingsProvider.tsx";
import { localRecord } from "../connect/bridge/localRecord.ts";
import { bookKey, parseBook, serializeBook } from "./storedBook.ts";

const useStoredBook = localRecord(parseBook, serializeBook);

/** Saved choices belong to a device and network. Wallet discovery stays separate. */
export function useBook() {
  const { settings: { network } } = useSettings();
  const { value: book, change, persistent } = useStoredBook(bookKey(network));
  return { book, change, persistent, network };
}
