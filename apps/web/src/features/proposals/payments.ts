import type { AssetRef, DecodedAction, Exact } from "@opensquadron/contracts";
import { compare, fromRaw, sum, toRaw } from "@opensquadron/risk";
import { NBSP, tokenPlaces } from "@opensquadron/ui-web";
import { verifiedToken } from "../../data/live/tokens.ts";
import { assetName } from "../../data/market/prices.ts";

type Transfer = Extract<DecodedAction, { kind: "transfer" }>;

export interface PaymentReview {
  lines: readonly Transfer[];
  /** Preserves the familiar single transfer heading when no other action needs emphasis. */
  heading?: string;
  destinations: number;
  repeated: boolean;
  total: { amount: Exact; asset: AssetRef; display: string } | null;
  notes: string[];
}

/** Keep significant digits, including lamports, without going through floats or display rounding. */
function figure(value: Exact, asset: AssetRef): string {
  const unit = assetName(asset);
  const [whole, fraction = ""] = value.split(".");
  const digits = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const places = fraction.padEnd(tokenPlaces(unit, asset.decimals), "0");
  return digits + (places ? "." + places : "") + NBSP + unit;
}

function validPrincipal(line: Transfer): boolean {
  const { amount, asset } = line;
  const known = verifiedToken(asset.mint);
  if (known && known.decimals !== asset.decimals) return false;
  try {
    const raw = toRaw(amount, asset.decimals, "towardZero");
    return compare(fromRaw(raw, asset.decimals), amount) === 0;
  } catch {
    return false;
  }
}

/**
 * Only sum comparable, outward payments from the same source account. Token
 * instructions carry destination token accounts. Their owners cannot be
 * inferred from the memo or the human-readable account creation instruction.
 */
export function paymentReview(actions: readonly DecodedAction[]): PaymentReview | null {
  const lines = actions.filter((a): a is Transfer => a.kind === "transfer");
  const first = lines[0];
  if (!first) return null;
  const destinations = new Set(lines.map(line => line.to)).size;
  const repeated = destinations < lines.length;
  const other = actions.filter(a => a.kind !== "transfer" && a.kind !== "compute.budget"
    && a.kind !== "memo" && a.kind !== "token.account.create").length;
  const setup = actions.some(a => a.kind === "token.account.create");
  const sameAsset = lines.every(line => line.asset.mint === first.asset.mint && line.asset.decimals === first.asset.decimals);
  const sameSource = lines.every(line => line.from === first.from && line.to !== line.from);
  const transferCount = lines.length + (lines.length === 1 ? " transfer" : " transfers");
  const heading = other ? transferCount + " and " + other + (other === 1 ? " other action" : " other actions")
    : lines.length < 2 ? undefined
    : repeated ? transferCount + " to " + destinations + (destinations === 1 ? " account" : " accounts")
    : "Send to " + destinations + (lines.every(line => line.asset.mint === "SOL") ? " addresses" : " accounts");
  const notes: string[] = [];
  if (repeated) notes.push("A destination appears more than once. Check each payment.");
  let total: PaymentReview["total"] = null;
  if (other) notes.push("Additional actions can change the vault balance. Review every instruction.");
  else if (!sameAsset) notes.push("These transfers use different tokens or decimal settings. Review each amount separately.");
  else if (!sameSource) notes.push("These transfers involve more than one source or return funds to the source. Check the accounts below.");
  else if (!lines.every(validPrincipal)) notes.push("The token amounts could not be verified at their stated precision.");
  else {
    const amount = sum(lines.map(line => line.amount));
    const asset = { ...first.asset, symbol: assetName(first.asset) };
    total = { amount, asset, display: figure(amount, asset) };
  }
  if (setup) notes.push("Account creation may require additional SOL for rent.");
  return { lines, destinations, repeated, total, notes, ...(heading && { heading }) };
}
