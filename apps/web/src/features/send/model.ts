/**
 * The form's arithmetic and rules. Pure: no React, no network. Money is an exact decimal string and
 * goes through the exact helpers of @opensquadron/risk; rounding is named at each call.
 */
import type { Address, AssetRef, Exact, U64, ValuedBalance } from "@opensquadron/contracts";
import { add, compare, divide, fromRaw, multiply, normalize, quantize, subtract, toRaw } from "@opensquadron/risk";
import { NBSP, tokenAmount } from "@opensquadron/ui-web";
import { isAddress } from "../../app/address.ts";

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

export type QuickKey = "25" | "50" | "max";

export interface Holding {
  asset: AssetRef;
  /** Raw base units. */
  raw: U64;
  balance: ValuedBalance;
}

/** The vault's own holdings of one vault, one row per asset, biggest value first. */
export function holdings(balances: readonly ValuedBalance[], vaultIndex: number): Holding[] {
  const rows = balances.filter((b) => b.holder === "vault" && b.vaultIndex === vaultIndex && compare(b.amount, "0") > 0);
  rows.sort((a, b) => compare(b.valueUsd ?? "0", a.valueUsd ?? "0"));
  return rows.map((b) => ({ asset: b.asset, raw: b.amount, balance: b }));
}

export function holdingAmount(h: Holding): Exact {
  return fromRaw(h.raw, h.asset.decimals);
}

/** Smallest balance the vault keeps after a send of this asset. Only SOL has one. */
export function reserveOf(asset: AssetRef): Exact {
  return asset.mint === "SOL" ? fromRaw(VAULT_RESERVE_LAMPORTS, 9) : "0";
}

/** What a typed character may add: digits and one point, no more places than the asset has. */
export function cleanAmount(text: string, decimals: number): string {
  let out = "";
  let seenPoint = false;
  let places = 0;
  for (const ch of text.replace(",", ".")) {
    if (ch >= "0" && ch <= "9") {
      if (seenPoint) {
        if (places >= decimals) continue;
        places += 1;
      }
      out += ch;
    } else if (ch === "." && !seenPoint && decimals > 0) {
      seenPoint = true;
      out += out === "" ? "0." : ".";
    }
  }
  return out.replace(/^0+(?=\d)/, "");
}

export type Amount =
  | { kind: "empty" }
  | { kind: "zero" }
  | { kind: "over"; value: Exact }
  | { kind: "ok"; value: Exact };

/** The typed text against what the vault holds. */
export function readAmount(text: string, held: Exact): Amount {
  if (text === "" || text === "0.") return { kind: "empty" };
  const value = normalize(text.endsWith(".") ? text.slice(0, -1) : text);
  if (compare(value, "0") <= 0) return { kind: "zero" };
  if (compare(value, held) > 0) return { kind: "over", value };
  return { kind: "ok", value };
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

export type RecipientCheck = { kind: "empty" } | { kind: "bad" } | { kind: "ok"; address: Address };

export function readRecipient(text: string): RecipientCheck {
  const t = text.trim();
  if (t === "") return { kind: "empty" };
  return isAddress(t) ? { kind: "ok", address: t } : { kind: "bad" };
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
  const rows = t === "" ? [...contacts] : contacts.filter((c) => c.label.toLowerCase().includes(t) || c.address.toLowerCase().startsWith(t));
  return rows.slice(0, limit);
}

export function labelOf(contacts: readonly Contact[], address: Address): string | null {
  return contacts.find((c) => c.address === address)?.label ?? null;
}

/** Transfers already proposed in this squadron name their recipient: those are not new. */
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

export function rawOf(amount: Exact, asset: AssetRef): U64 {
  return toRaw(amount, asset.decimals, "towardZero");
}

/** The exact amount, at least as many places as the asset shows: "25.00 USDC". */
export function shownAmount(amount: string, symbol: string, decimals: number): string {
  const shown = tokenAmount(amount, symbol, decimals, "towardZero");
  const places = shown.split(NBSP)[0]?.split(".")[1]?.length ?? 0;
  const exactPlaces = amount.split(".")[1]?.length ?? 0;
  return exactPlaces > places ? `${amount}${NBSP}${symbol}` : shown;
}
