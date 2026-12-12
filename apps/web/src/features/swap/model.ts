import { U64Schema } from "@opensquadron/contracts";
import type { Address, AssetRef, Exact, U64, ValuedBalance } from "@opensquadron/contracts";
import { compare, divide, fromRaw, multiply, normalize, subtract, toRaw } from "@opensquadron/risk";
import { USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import type { JupiterQuoteResponse } from "@opensquadron/swap";
import { isAddress, shortAddress } from "../../app/address.ts";
import { VERIFIED_TOKENS, verifiedSymbol } from "../../data/live/tokens.ts";
import { VAULT_RESERVE_LAMPORTS } from "../send/model.ts";

export const SOL: AssetRef = { mint: "SOL", decimals: 9, symbol: "SOL" };
export const USDC: AssetRef = { mint: USDC_MINT, decimals: 6, symbol: "USDC" };
export const SLIPPAGES = [10, 50, 100, 200];
export const QUOTE_LIFETIME = 30_000;
export const REFRESH_INTERVAL = 15_000;
export const spl = (asset: AssetRef): Address => asset.mint === "SOL" ? WSOL_MINT : asset.mint;
export const bpsText = (bps: number) => `${Math.floor(bps / 100)}.${String(bps % 100).padStart(2, "0")}%`;

// A symbol in portfolio metadata cannot name an arbitrary mint SOL or USDC.
export function unit(asset: AssetRef): string {
  if (asset.mint === "SOL") return "SOL";
  if (asset.mint === USDC_MINT) return "USDC";
  if (asset.mint === WSOL_MINT) return "wSOL";
  return verifiedSymbol(asset.mint, asset.decimals) ?? shortAddress(asset.mint);
}

export interface Choice { asset: AssetRef; raw: U64 }
export function choices(rows: readonly ValuedBalance[], vaultIndex: number, vault: Address): Choice[] {
  const assets = new Map<string, Choice>();
  for (const row of rows) {
    if (row.vaultIndex !== vaultIndex || row.owner !== vault || row.holder !== "vault" || row.amount === "0") continue;
    const { mint, decimals } = row.asset;
    if (mint !== "SOL" && !isAddress(mint)) continue;
    const asset = mint === USDC_MINT ? USDC : mint === "SOL" ? SOL : { mint, decimals, symbol: unit(row.asset) };
    const raw = (BigInt(assets.get(mint)?.raw ?? "0") + BigInt(row.amount)).toString();
    assets.set(mint, { asset, raw });
  }
  // A vault can receive a pinned asset even before it has an associated token account.
  for (const { mint, symbol, decimals } of VERIFIED_TOKENS.values()) {
    if (!assets.has(mint) && mint !== WSOL_MINT) assets.set(mint, { asset: { mint, symbol, decimals }, raw: "0" });
  }
  return [...assets.values()];
}

export function choosePair(list: Choice[], from: string | null, to: string | null): [Choice, Choice] {
  const sell = list.find(x => x.asset.mint === from) ?? list[0]!;
  const available = list.filter(x => spl(x.asset) !== spl(sell.asset));
  const buy = available.find(x => x.asset.mint === to)
    ?? available.find(x => x.asset.mint === (sell.asset.mint === "SOL" ? USDC_MINT : "SOL"))
    ?? available[0]!;
  return [sell, buy];
}

// Leave room to open the temporary wSOL account and, when needed, a receiving ATA.
// Actual balances and rent are checked in the on-device simulation.
export function maxAmount(sell: Choice, buy: Choice): Exact {
  const held = fromRaw(sell.raw, sell.asset.decimals);
  if (sell.asset.mint !== "SOL") return held;
  const rent = buy.raw === "0" ? "0.00407856" : "0.00203928";
  const spendable = subtract(subtract(held, fromRaw(VAULT_RESERVE_LAMPORTS, 9)), rent);
  return compare(spendable, "0") > 0 ? spendable : "0";
}

export function quickAmount(sell: Choice, buy: Choice, share: "25" | "50" | "100"): Exact {
  const limit = maxAmount(sell, buy);
  const portion = divide(multiply(fromRaw(sell.raw, sell.asset.decimals), share), "100", {
    places: sell.asset.decimals, rounding: "towardZero",
  });
  return compare(portion, limit) > 0 ? limit : portion;
}

export type Amount = { raw: U64; problem?: never } | { raw?: never; problem: string };
export function amountOf(text: string, sell: Choice): Amount {
  const { asset } = sell;
  if (!text) return { problem: "" };
  const value = text.trim().replace(",", ".");
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value) || value.length > 80) return { problem: "Enter a decimal amount." };
  if ((value.split(".")[1]?.length ?? 0) > asset.decimals) {
    return { problem: `Use at most ${asset.decimals} decimal places for ${unit(asset)}.` };
  }
  const exact = value.replace(/^\./, "0.").replace(/\.$/, "").replace(/^0+(?=\d)/, "");
  let raw: U64;
  try { raw = toRaw(exact, asset.decimals, "towardZero"); }
  catch { return { problem: "This exceeds the vault balance." }; }
  if (raw === "0") return { problem: "Enter an amount above zero." };
  if (!U64Schema.safeParse(raw).success || BigInt(raw) > BigInt(sell.raw)) return { problem: "This exceeds the vault balance." };
  return { raw };
}

export interface SwapInput {
  multisig: Address;
  vaultIndex: number;
  vault: Address;
  sellBalance: U64;
  sell: AssetRef;
  buy: AssetRef;
  raw: U64;
  slippage: number;
}

export function rate(input: SwapInput, out: U64): string {
  const price = divide(fromRaw(out, input.buy.decimals), fromRaw(input.raw, input.sell.decimals), {
    places: Math.max(8, input.buy.decimals), rounding: "towardZero",
  });
  const label = normalize(price) === "0" ? "less than " + fromRaw("1", Math.max(8, input.buy.decimals)) : normalize(price);
  return `1 ${unit(input.sell)} ≈ ${label} ${unit(input.buy)}`;
}

export function impact(quote: JupiterQuoteResponse): string {
  const value = quote.priceImpactPct;
  if (typeof value !== "string" || !/^-?\d{1,4}(?:\.\d{1,36})?$/.test(value)) return "Unavailable";
  const pct = multiply(value, "100");
  if (compare(pct, "0") > 0 && compare(pct, "0.01") < 0) return "<0.01%";
  return normalize(divide(pct, "1", { places: 2, rounding: "awayFromZero" })) + "%";
}

export function routeFees(quote: JupiterQuoteResponse, input: SwapInput): string {
  const fees: string[] = [];
  for (const { swapInfo: hop } of quote.routePlan) {
    if (!U64Schema.safeParse(hop.feeAmount).success) return "Not itemized";
    if (hop.feeAmount === "0") continue;
    const asset = [input.sell, input.buy].find(a => spl(a) === hop.feeMint);
    if (!asset) return "Not itemized";
    fees.push(`${fromRaw(hop.feeAmount!, asset.decimals)} ${unit(asset)}`);
  }
  return fees.join(" + ") || "None quoted";
}
