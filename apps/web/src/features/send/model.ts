/**
 * The form's arithmetic and rules. Pure: no React, no network. Money is an exact decimal string and
 * goes through the exact helpers of @opensquadron/risk; rounding is named at each call.
 */
import type { Address, AssetRef, Exact, U64, ValuedBalance } from "@opensquadron/contracts";
import { U64_MAX } from "@opensquadron/contracts";
import { add, compare, divide, fromRaw, multiply, normalize, quantize, subtract, toRaw } from "@opensquadron/risk";
import { NBSP, tokenAmount } from "@opensquadron/ui-web";
import { verifiedSymbol, verifiedToken, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { assetLabel, isAddress } from "../../app/address.ts";
import type { AccountBalance } from "../../data/api/index.ts";
import { accountGroups, type AccountGroup } from "./accounts.ts";

/** Lamports a system account must keep to stay open: 128 bytes of account overhead at 6,960 lamports per byte. */
export const VAULT_RESERVE_LAMPORTS: U64 = "890880";
/** Five thousand lamports per signature; the outer transaction has one signer, the connected key. */
export const FEE_LAMPORTS_PER_SIGNATURE = 5000n;
/**
 * Rent of the proposal and vault transaction accounts, as measured in PLAN section 3.5 (about 0.0037
 * SOL). It is paid by the creating key and returns to the rent collector when the proposal closes.
 * Unchecked per message size: the squads builder does not report it yet (change request).
 */
export const PROPOSAL_RENT: Exact = "0.0037";

// Four new token accounts, a 192-byte memo and approval use 1,178 of 1,232 bytes.
// A fifth would need a buffer. Keep every entry intact when switching assets.
export const RECIPIENT_LIMIT = 4;
export interface Payment {
  recipient: Address;
  amount: Exact;
}

export function paymentsOf(first: Payment & { additional?: readonly Payment[] }): Payment[] {
  return [first, ...(first.additional ?? [])].map(({ recipient, amount }) => ({ recipient, amount }));
}

/** A memo is public. Preserve the whole paste so an overlong value can never sign as a truncated one. */
export function memoIssue(text: string): string | null {
  if (text.length > 64) return "Keep the memo within 64 characters.";
  if (/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(text) ||
      new TextDecoder().decode(new TextEncoder().encode(text)) !== text)
    return "Use a single line of readable text for the memo.";
  return null;
}

export type QuickKey = "25" | "50" | "max";

export interface Holding {
  asset: AssetRef;
  /** Raw base units. */
  raw: U64;
  balance: AccountBalance;
}

/** The available balance is the associated row alone. Keep the split marker even
 * for a usable source so an assistant draft never acquires a new permission. */
export function transferSources(balances: readonly AccountBalance[], vaultIndex: number) {
  const rows: Holding[] = [];
  const multiple = new Set<string>();
  const groups = new Map<string, AccountGroup>();
  for (const group of accountGroups(balances, vaultIndex)) {
    groups.set(group.asset.mint, group);
    if (group.accounts > 1) multiple.add(group.asset.mint);
    const balance = group.available;
    if (balance) rows.push({ asset: balance.asset, raw: balance.amount, balance });
  }
  rows.sort((a, b) => compare(b.balance.valueUsd ?? "0", a.balance.valueUsd ?? "0"));
  return { rows, multiple, groups };
}

/** One unambiguous funded holding per mint, by value. */
export function holdings(balances: readonly ValuedBalance[], vaultIndex: number): Holding[] {
  return transferSources(balances, vaultIndex).rows;
}

export function holdingAmount(h: Holding): Exact {
  return fromRaw(h.raw, h.asset.decimals);
}

/** Smallest balance the vault keeps after a send of this asset. Only SOL has one. */
export function reserveOf(asset: AssetRef): Exact {
  return asset.mint === "SOL" ? fromRaw(VAULT_RESERVE_LAMPORTS, 9) : "0";
}

/** A source key is a check against the associated address on this network, never an instruction target. */
export function sendSelection(search: string, network?: string): {
  vaultIndex: number; mint: string | null; recipient?: Address; source?: Address;
} | null {
  const params = new URLSearchParams(search);
  const vault = params.get("vault") ?? "0";
  const mint = params.get("mint");
  const recipient = params.get("recipient");
  const source = params.get("source");
  if ([...params.keys()].some(name => /^(source|network)(\[.*\])?$/i.test(name.trim()) &&
      name !== "source" && name !== "network")) return null;
  if (source !== null || params.has("network")) {
    if (!source || !isAddress(source) || !params.has("vault") || !mint || mint === "SOL" ||
        params.getAll("source").length !== 1 || params.getAll("network").length !== 1 ||
        !network || params.get("network") !== network) return null;
  }
  const alternate = [...params.keys()].some((name) => name !== "recipient" && /^(recipient(s|\[[^\]]*\])?|address|to)$/i.test(name.trim()));
  if (alternate || params.getAll("recipient").length > 1 ||
      (recipient !== null && (recipient !== recipient.trim() || readRecipient(recipient).kind !== "ok"))) return null;
  if (params.getAll("vault").length > 1 || params.getAll("mint").length > 1 ||
      !/^(?:0|[1-9]\d{0,2})$/.test(vault) || Number(vault) > 255 ||
      (mint !== null && mint !== "SOL" && !isAddress(mint))) return null;
  return { vaultIndex: Number(vault), mint, ...(recipient === null ? {} : { recipient }), ...(source ? { source } : {}) };
}

/** A token name is metadata. Never let it impersonate native SOL or hide the mint with control characters. */
export function sendLabel(asset: AssetRef): string {
  if (asset.mint === "SOL") return "SOL";
  const symbol = verifiedSymbol(asset.mint, asset.decimals);
  if (asset.mint === WRAPPED_SOL_MINT && asset.decimals === 9) return "wSOL";
  return symbol ?? assetLabel({ mint: asset.mint });
}

export type Amount =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "precision" }
  | { kind: "zero" }
  | { kind: "reserve" }
  | { kind: "over"; value: Exact }
  | { kind: "ok"; value: Exact };

/**
 * Preserve an invalid entry so the person can fix it. Stripping signs/grouping or truncating
 * fractional digits can silently create a different payment, especially for zero-decimal mints.
 */
export function readAmount(text: string, held: Exact, asset?: AssetRef): Amount {
  const entered = text.trim();
  if (entered === "" || entered === "." || entered === "0.") return { kind: "empty" };
  if (entered.length > 276 || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(entered)) return { kind: "invalid" };
  const [integer, fraction] = entered.split(".");
  if (asset && fraction !== undefined && (!asset.decimals || fraction.length > asset.decimals)) return { kind: "precision" };
  const whole = integer?.replace(/^0+(?=\d)/, "") || "0";
  const value = normalize(fraction ? whole + "." + fraction : whole);
  if (compare(value, "0") <= 0) return { kind: "zero" };
  if (compare(value, held) > 0) return { kind: "over", value };
  if (asset?.mint === "SOL" && compare(add(value, reserveOf(asset)), held) > 0) return { kind: "reserve" };
  return { kind: "ok", value };
}

/** The wire integer must round-trip exactly and fit its eight bytes. */
export function rawOf(amount: Exact, asset: AssetRef): U64 {
  if (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255 ||
      !/^(?:0|[1-9]\d{0,19})(?:\.\d{1,255})?$/.test(amount) ||
      (amount.split(".")[1]?.length ?? 0) > asset.decimals) throw new RangeError("Invalid token precision.");
  const raw = toRaw(amount, asset.decimals, "towardZero");
  if (BigInt(raw) <= 0n || BigInt(raw) > U64_MAX || compare(fromRaw(raw, asset.decimals), amount) !== 0)
    throw new RangeError("Invalid token amount.");
  return raw;
}

/** 25%, 50% of the balance, or all of it less the reserve. Rounds down to the asset's own places. */
export function quickAmount(key: QuickKey, held: Exact, asset: AssetRef): Exact {
  const spendable = (() => {
    const left = subtract(held, reserveOf(asset));
    return compare(left, "0") < 0 ? "0" : left;
  })();
  if (key === "max") return spendable;
  const share = divide(multiply(held, key), "100", { places: asset.decimals, rounding: "towardZero" });
  return compare(share, spendable) > 0 ? spendable : share;
}

/** True when `value` takes the SOL balance down to its reserve: the preview then says so. */
export function atReserve(value: Exact, held: Exact, asset: AssetRef): boolean {
  if (asset.mint !== "SOL") return false;
  return compare(add(value, reserveOf(asset)), held) === 0;
}

/** Summary amounts match the dashboard. Never copy a rounded display into the payment input. */
export function balanceText(held: Exact, asset: AssetRef): string {
  if (asset.mint !== "SOL") return shownAmount(held, sendLabel(asset), asset.decimals);
  const summary = tokenAmount(held, "SOL", 9, "halfEven");
  return compare(held, "0") > 0 && summary.startsWith(`0.0000${NBSP}`) ? `<0.0001${NBSP}SOL` : summary;
}

/** The local token list is keyed by both mint and precision. A supplied symbol never counts as evidence. */
export function assetIdentity(asset: AssetRef): string {
  if (asset.mint === "SOL") return "Native SOL";
  const known = verifiedToken(asset.mint);
  const digits = asset.decimals === 1 ? "1 decimal" : `${asset.decimals} decimals`;
  return known && known.decimals === asset.decimals
    ? `${known.name} · Built-in token list · ${digits}` : `Unverified token · ${digits}`;
}

export type RecipientCheck = { kind: "empty" } | { kind: "bad" } | { kind: "ok"; address: Address };

export function readRecipient(text: string): RecipientCheck {
  const t = text.trim();
  if (t === "") return { kind: "empty" };
  return t !== "11111111111111111111111111111111" && isAddress(t) ? { kind: "ok", address: t } : { kind: "bad" };
}

export interface Contact {
  label: string;
  address: Address;
  /** Where the label comes from, for the row's second line. */
  from: "book" | "member";
}

/** Contacts whose label or key starts with what was typed; all of them when nothing is typed. */
export function suggest(contacts: readonly Contact[], typed: string, limit = 4): Contact[] {
  const t = typed.trim().toLowerCase();
  const rows = t === "" ? [...contacts] : contacts.filter((c) => c.label.toLowerCase().includes(t) || c.address.startsWith(typed.trim()));
  return rows.slice(0, limit);
}

export function labelOf(contacts: readonly Contact[], address: Address): string | null {
  return contacts.find((c) => c.address === address)?.label ?? null;
}

/** Only completed payments and local contacts establish a known recipient. */
export function knownRecipients(contacts: readonly Contact[], priorTo: readonly Address[]): Set<Address> {
  return new Set([...contacts.map((c) => c.address), ...priorTo]);
}

/** The fee of the outer transaction in SOL: one signature, plus a priority fee when the check reports one. */
export function networkFee(priorityLamports: U64 = "0"): Exact {
  return fromRaw((FEE_LAMPORTS_PER_SIGNATURE + BigInt(priorityLamports)).toString(), 9);
}

export interface Preview {
  fee: Exact;
  rent: Exact;
  after: Exact;
  gets: Exact;
  keepsReserve: Exact | null;
}

export function previewOf(amount: Exact, held: Exact, asset: AssetRef, priorityLamports?: U64): Preview {
  const after = subtract(held, amount);
  return {
    fee: networkFee(priorityLamports),
    rent: PROPOSAL_RENT,
    after,
    gets: amount,
    keepsReserve: atReserve(amount, held, asset) ? reserveOf(asset) : null,
  };
}

/** The value in USD of an amount at the balance's price, two places, rounded to nearest even. */
export function valueUsd(amount: Exact, price: Exact | undefined): Exact | null {
  if (price === undefined) return null;
  return quantize(multiply(amount, price), { places: 2, rounding: "halfEven" });
}

/** The exact amount, at least as many places as the asset shows: "25.00 USDC". */
export function shownAmount(amount: string, symbol: string, decimals: number): string {
  const shown = tokenAmount(amount, symbol, decimals, "towardZero");
  const [grouped, places = ""] = shown.split(NBSP)[0]!.split(".");
  const exact = amount.split(".")[1] ?? "";
  return exact.length > places.length ? `${grouped}.${exact}${NBSP}${symbol}` : shown;
}
