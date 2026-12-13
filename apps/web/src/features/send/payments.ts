import type { Address, AssetRef, Exact } from "@opensquadron/contracts";
import { compare, subtract, sum } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { labelOf, quickAmount, readAmount, readRecipient, RECIPIENT_LIMIT, shownAmount, suggest } from "./model.ts";
import type { Contact, Payment } from "./model.ts";
import { WORDS } from "./words.ts";

export type Entry = Readonly<{
  id: number;
  amount: string;
  recipient: string;
  fromLink?: boolean;
  picked?: { address: string; label: string; scope: string };
  contactNotice?: boolean;
  /** Never retain requester-supplied names, messages or the payment URL. */
  fromPayment?: { recipient: string; amount: string; mint: string };
}>;

export function blank(id: number): Entry {
  return { id, recipient: "", amount: "" };
}

export function chosen(entry: Entry, recipient: string, picked?: Entry["picked"]): Entry {
  return { id: entry.id, amount: entry.amount, recipient, ...(picked ? { picked } : {}),
    ...(entry.fromPayment ? { fromPayment: entry.fromPayment } : {}) };
}

type Options = {
  asset?: AssetRef | undefined;
  symbol: string;
  held: Exact;
  multisig: Address;
  vault: string;
  vaultAddress?: Address | undefined;
  payer: Address | null;
  contacts: Contact[];
  scope: string;
  known: Set<Address>;
};

export function lostContact(row: Entry, scope: string, contacts: Contact[]): boolean {
  const choice = row.picked;
  return !!choice && (choice.scope !== scope || !contacts.some(c =>
    c.from === "book" && c.address === choice.address && c.label === choice.label));
}

/** The same ordered entries drive inline errors, quick amounts, the summary and the signing request. */
export function evaluate(entries: readonly Entry[], options: Options) {
  const { asset, held, multisig, vault, vaultAddress, payer, contacts, scope, known, symbol } = options;
  const amounts = entries.map(row => readAmount(row.amount, held, asset));
  const recipients = entries.map(row => readRecipient(row.recipient));
  const many = entries.length > 1;
  const max = asset ? quickAmount("max", held, asset) : "0";
  const rows = entries.map((entry, i) => {
    const amount = amounts[i]!;
    const recipient = recipients[i]!;
    const address = recipient.kind === "ok" ? recipient.address : null;
    const choices = suggest(contacts, entry.recipient);
    const duplicate = !!address && recipients.some((r, j) => j !== i && r.kind === "ok" && r.address === address);
    const changed = lostContact(entry, scope, contacts);
    const amountMessage =
      amount.kind === "over" ? WORDS.overBalance(vault)
      : amount.kind === "zero" ? WORDS.zeroAmount
      : amount.kind === "invalid" ? "Use digits and a decimal point, without grouping separators."
      : amount.kind === "precision" ? asset?.decimals ? `Use at most ${asset.decimals} decimal places.` : "This token only allows whole amounts."
      : amount.kind === "reserve" ? max === "0" ? "Add SOL to cover rent before sending." : "Leave 0.00089088 SOL for rent. Choose Max to keep the reserve."
      : undefined;
    const recipientMessage = changed || entry.contactNotice ? "The saved contact changed. Choose the address again."
      : address && (address === vaultAddress || address === multisig || address === asset?.mint) ? "Choose a different wallet or vault."
      : address && address === payer && asset?.mint === "SOL" ? "SOL to the wallet paying the fee can’t be simulated. Connect another member wallet."
      : duplicate ? "This recipient appears more than once. Combine the amounts or use another address."
      : recipient.kind === "bad" && !choices.length ? WORDS.badAddress : undefined;
    const isNew = !!address && !known.has(address) &&
      (!asset || asset.mint === "SOL" || ![TOKEN_PROGRAM, TOKEN_2022_PROGRAM].some(program =>
        known.has(associatedTokenAddress(address, asset.mint, program))));
    const label = address ? labelOf(contacts, address) : null;
    const rest = amounts.filter((_, j) => i !== j);
    const remaining = rest.every(a => a.kind === "empty" || a.kind === "ok")
      ? subtract(max, sum(rest.flatMap(a => a.kind === "ok" ? [a.value] : []))) : "0";
    return {
      entry, amount, amountMessage, recipient, recipientMessage, choices, isNew, label, changed,
      remaining: compare(remaining, "0") > 0 ? remaining : "0",
    };
  });
  const complete = amounts.every(a => a.kind === "ok");
  const total = complete ? sum(amounts.map(a => a.value)) : null;
  const limit = entries.length > RECIPIENT_LIMIT;
  const combinedError = limit ? `Use at most ${RECIPIENT_LIMIT} recipients per proposal.`
    : asset && total && compare(total, max) > 0
      ? `Together these payments exceed the available ${shownAmount(max, symbol, asset.decimals)}${asset.mint === "SOL" ? " after the rent reserve" : ""}.`
      : null;
  const payments: Payment[] = rows.flatMap(row => row.amount.kind === "ok" && row.recipient.kind === "ok" && !row.recipientMessage
    ? [{ recipient: row.recipient.address, amount: row.amount.value }] : []);
  const ready = payments.length === rows.length && !combinedError && !!payments[0];
  const metadata = rows.map(({ label, isNew }) => ({ label, isNew }));
  return { rows, total, combinedError, payments: ready ? payments : null, many, max, metadata };
}

export type PaymentRow = ReturnType<typeof evaluate>["rows"][number];
export type RecipientInfo = ReturnType<typeof evaluate>["metadata"][number];
