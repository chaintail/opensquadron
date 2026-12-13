/**
 * Display-only projection shared by hosted reads, offline reads and the card.
 * A transfer's destination is an account. Neither an account creation detail nor
 * the proposal memo tells us who owns it.
 */
import type { AssetRef, DecodedAction, Exact } from "@opensquadron/contracts";
import { KEYLESS_ASSETS } from "@opensquadron/market/keyless";
import { compare, fromRaw, sum, toRaw } from "@opensquadron/risk";

type Payment = Extract<DecodedAction, { kind: "transfer" }>;
const decimals = { SOL: 9, USDC: 6, BTC: 8, ETH: 8 };
const pinned = new Map<string, { symbol: string; decimals: number }>([
  ["SOL", { symbol: "SOL", decimals: 9 }],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", { symbol: "USDT", decimals: 6 }],
  ["octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ", { symbol: "OTK", decimals: 9 }],
]);
for (const { mint, symbol } of KEYLESS_ASSETS) {
  pinned.set(mint, { symbol: symbol === "SOL" ? "wSOL" : symbol, decimals: decimals[symbol] });
}

/** Only attach a familiar symbol to its pinned mint and precision. */
export function paymentUnit(asset: AssetRef): string {
  const known = pinned.get(asset.mint);
  if (known && known.decimals === asset.decimals) return known.symbol;
  return asset.mint === "SOL" ? "SOL" : "mint " + asset.mint;
}

function cleanAsset(asset: AssetRef): AssetRef {
  const { mint, decimals, symbol } = asset;
  const known = pinned.get(mint);
  if (symbol === undefined || (known && known.decimals === decimals && symbol === known.symbol)) return asset;
  return { mint, decimals };
}

/** Keep every action, amount and mint. An unverified ticker is optional metadata. */
export function displayAction(action: DecodedAction): DecodedAction {
  if (action.kind === "transfer" || action.kind === "perp.collateral") return { ...action, asset: cleanAsset(action.asset) };
  if (action.kind === "swap") return { ...action, sell: cleanAsset(action.sell), buy: cleanAsset(action.buy) };
  if ((action.kind === "perp.open" || action.kind === "perp.close") && action.collateral) {
    return { ...action, collateral: { ...action.collateral, asset: cleanAsset(action.collateral.asset) } };
  }
  return action;
}

function exactPayment({ amount, asset }: Payment): boolean {
  const known = pinned.get(asset.mint);
  if (known && asset.decimals !== known.decimals) return false;
  try {
    const raw = toRaw(amount, asset.decimals, "towardZero");
    return compare(fromRaw(raw, asset.decimals), amount) === 0;
  } catch {
    return false;
  }
}

export function isSupportingAction(action: DecodedAction): boolean {
  return action.kind === "memo" || action.kind === "compute.budget" || action.kind === "token.account.create";
}

export interface PaymentSummary {
  transfers: Payment[];
  destinations: number;
  additional: number;
  repeated: boolean;
  /** Only the transferred principal. Account rent and fees are separate. */
  total?: { amount: Exact; unit: string };
  /** A normal single payment keeps the familiar decoded title. */
  heading?: string;
  notes: string[];
}

/** A draft may list the requested wallet addresses before token accounts have been resolved. */
export function paymentSummary(actions: readonly DecodedAction[],
  role: "decodedAccounts" | "addresses" = "decodedAccounts"): PaymentSummary | undefined {
  const transfers = actions.filter((a): a is Payment => a.kind === "transfer");
  const first = transfers[0];
  if (!first) return undefined;
  const additional = actions.filter(a => a.kind !== "transfer" && !isSupportingAction(a)).length;
  const destinations = new Set(transfers.map(a => a.to)).size;
  const repeated = destinations < transfers.length;
  const sameAsset = transfers.every(a => a.asset.mint === first.asset.mint && a.asset.decimals === first.asset.decimals);
  const sameSource = transfers.every(a => a.from === first.from);
  const self = transfers.some(a => a.to === a.from);
  const valid = transfers.every(exactPayment);
  const comparable = !additional && sameAsset && sameSource && !self && valid;
  const notes: string[] = [];
  if (repeated) notes.push("A destination appears more than once.");
  if (additional) notes.push("Other actions can change the balance.");
  if (!sameAsset) notes.push("Different tokens or precisions. Check each amount separately.");
  if (!sameSource) notes.push(role === "addresses" ? "Transfers use different source addresses." : "Transfers use different source accounts.");
  if (self) notes.push(role === "addresses" ? "A transfer returns to its source address." : "A transfer returns to its source account.");
  if (!valid) notes.push("Check token precision before relying on these amounts.");
  if (actions.some(a => a.kind === "token.account.create")) notes.push("Token account setup may also require SOL for rent.");
  const result: PaymentSummary = { transfers, destinations, additional, repeated, notes };
  if (comparable) result.total = { amount: sum(transfers.map(a => a.amount)), unit: paymentUnit(first.asset) };
  if (transfers.length > 1 || !comparable) {
    const unit = role === "addresses" || transfers.every(a => a.asset.mint === "SOL") ? (destinations === 1 ? "address" : "addresses")
      : (transfers.every(a => a.asset.mint !== "SOL") ? "token " : "") + (destinations === 1 ? "account" : "accounts");
    result.heading = transfers.length + (transfers.length === 1 ? " transfer" : " transfers") + " to " + destinations + " " + unit;
    if (additional) result.heading += " and " + additional + (additional === 1 ? " other action" : " other actions");
  }
  return result;
}
