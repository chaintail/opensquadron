/** The address book: labels for keys, kept on this device. Not tied to one squadron, so the path has no :multisig. */
import { AddressBook } from "./AddressBook.tsx";

export const path = "/addressbook";
export const title = "Address book";
export const nav = { order: 82 };
export const element = <AddressBook />;
