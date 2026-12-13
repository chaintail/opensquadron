import { U64Schema } from "@opensquadron/contracts";
import type { Address, AssetRef, Exact, U64 } from "@opensquadron/contracts";
import { compare, divide, fromRaw, multiply, normalize, subtract, toRaw } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import type { JupiterQuoteResponse } from "@opensquadron/swap";
import { isAddress, shortAddress } from "../../app/address.ts";
import type { AccountBalance } from "../../data/api/index.ts";
import { VERIFIED_TOKENS, verifiedSymbol } from "../../data/live/tokens.ts";
import { accountGroups, sourceNote } from "../send/index.ts";
import { VAULT_RESERVE_LAMPORTS } from "../send/model.ts";

export const SOL: AssetRef = { mint: "SOL", decimals: 9, symbol: "SOL" };
export const USDC: AssetRef = { mint: USDC_MINT, decimals: 6, symbol: "USDC" };
export const SLIPPAGES = [10, 50, 100, 200];
export const draftSlippageAllowed = (bps: number) => Number.isSafeInteger(bps) && bps >= 0 && bps <= 200;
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

/** Display evidence can constrain the paired device check. It never supplies an instruction account. */
interface SellAccount { address: Address; program: Address; slot: number; totalRaw: string }
export interface Choice {
  asset: AssetRef;
  /** Amount usable for this sale. Never the sum of multiple token accounts. */
  raw: U64;
  totalRaw?: string;
  account?: SellAccount;
  sourceProblem?: string;
  receiveProblem?: string;
}

export function sourceKey(vault: Address, sell: Choice, network: string) {
  return [network, vault, sell.asset.mint, sell.asset.decimals, sell.account?.program, sell.account?.address].join("/");
}

// A link can narrow an operation, never redirect it to a different account.
export function swapSelection(search: string) {
  const params = new URLSearchParams(search);
  const vault = params.get("vault");
  const from = params.get("from");
  const to = params.get("to");
  const source = params.get("source");
  const network = params.get("network");
  const duplicate = ["vault", "from", "to", "source", "network"].some(k => params.getAll(k).length > 1);
  const invalidVault = vault !== null && (!/^(0|[1-9]\d{0,2})$/.test(vault) || Number(vault) > 255);
  const invalidMint = [from, to].some(m => m !== null && m !== "SOL" && !isAddress(m));
  const invalidSource = (source !== null || network !== null) &&
    (!source || !isAddress(source) || !from || from === "SOL" || vault === null || network !== "mainnet-beta");
  const reason = duplicate ? "This link specifies more than one value for the same selection."
    : invalidVault ? "This link has an invalid vault number."
    : invalidMint ? "This link has an invalid token address."
    : invalidSource ? "This link needs the vault, token and associated account on mainnet." : null;
  return { vault, from, to, reason, ...(source && network && { source, network }) };
}

export function selectionProblem(sell: Choice, buy: Choice, from: string | null, to: string | null, source?: Address): string | null {
  if (from !== null && sell.asset.mint !== from) return "The asset to sell is unavailable in this vault.";
  if (source && source !== sell.account?.address) {
    return sell.sourceProblem ?? "This associated account is unavailable for the selected vault and token. Refresh Assets.";
  }
  if (to !== null && buy.asset.mint !== to) {
    if (spl(sell.asset) === (to === "SOL" ? WSOL_MINT : to)) return "Select two different assets to swap.";
    return "The requested receiving asset is unavailable.";
  }
  return null;
}

/** External requests retain their single-account restriction. A legacy provider can preview
 * a single row for those requests, but cannot establish a source for the direct form. */
export function choices(rows: readonly AccountBalance[], vaultIndex: number, vault: Address, mode: "direct" | "request" = "direct"): Choice[] {
  const assets = new Map<string, Choice>();
  const byMint = new Map<string, AccountBalance[]>();
  for (const row of rows) {
    if (row.vaultIndex !== vaultIndex || row.holder !== "vault") continue;
    const same = byMint.get(row.asset.mint);
    if (same) same.push(row);
    else byMint.set(row.asset.mint, [row]);
  }
  for (const group of accountGroups(rows, vaultIndex)) {
    const { mint, decimals } = group.asset;
    if (mint !== "SOL" && !isAddress(mint)) continue;
    const expected = VERIFIED_TOKENS.get(mint)?.decimals;
    const asset = mint === USDC_MINT ? USDC : mint === "SOL" ? SOL : { mint, decimals, symbol: unit(group.asset) };
    const { totalRaw, available } = group;
    const same = byMint.get(mint)!;
    const token = available?.tokenAccount;
    const choice: Choice = { asset, raw: "0", totalRaw };
    const invalid = "Couldn’t verify the associated account. Refresh balances or choose another asset.";
    const native = mint === "SOL";
    const preview = mode === "request" && same.length === 1 && !same[0]!.tokenAccount;
    if ((expected !== undefined && expected !== decimals) || same.some(b => b.asset.decimals !== decimals)) {
      choice.receiveProblem = "Token decimals do not match. Refresh the vault before swapping.";
    } else if (same.some(b => b.owner !== vault) || (native && (same.length !== 1 || same[0]!.tokenAccount))) {
      choice.receiveProblem = "Couldn’t verify this vault balance. Refresh Assets.";
    } else if (mode === "request" && group.accounts > 1) {
      choice.receiveProblem = "This balance is split across token accounts. Start a new swap to choose the associated account.";
    } else if (!native && !preview) {
      if (group.problem === "unverified") choice.receiveProblem = sourceNote(group, unit(asset));
      else if (!canonical(same, vault, mint)) choice.receiveProblem = invalid;
      // The independent Jupiter vault route check accepts classic SPL accounts only.
      else if (same[0]!.tokenAccount?.program !== TOKEN_PROGRAM) choice.receiveProblem = "Token-2022 swaps aren’t supported. Choose another asset.";
      else if (group.problem === "unsupported") choice.receiveProblem = "Swaps don’t support this token account. Choose another asset.";
      else if (group.problem === "frozen") choice.receiveProblem = sourceNote(group, unit(asset));
      else if (!available) choice.sourceProblem = sourceNote(group, unit(asset));
    }
    if (choice.receiveProblem) choice.sourceProblem = choice.receiveProblem;
    if (available && !choice.sourceProblem) {
      choice.raw = available.amount;
      if (token) choice.account = { address: token.address, program: token.program, slot: token.slot, totalRaw };
    }
    assets.set(mint, choice);
  }
  // A vault can receive a pinned asset even before it has an associated token account.
  for (const { mint, symbol, decimals } of VERIFIED_TOKENS.values()) {
    if (!assets.has(mint) && mint !== WSOL_MINT) assets.set(mint, { asset: { mint, symbol, decimals }, raw: "0" });
  }
  return [...assets.values()];
}

function canonical(rows: readonly AccountBalance[], vault: Address, mint: Address) {
  const program = rows[0]?.tokenAccount?.program;
  if (!program || !isAddress(vault) || ((mint === USDC_MINT || mint === WSOL_MINT) && program !== TOKEN_PROGRAM)) return false;
  const address = associatedTokenAddress(vault, mint, program);
  return rows.every(({ tokenAccount: t }) => t && t.address !== vault && t.address !== mint &&
    t.program === program && t.associated === (t.address === address));
}

export function choosePair(list: Choice[], from: string | null, to: string | null): [Choice, Choice] {
  const requestedBuy = list.find(x => x.asset.mint === to);
  // An empty SOL row and unfunded token accounts can be valid destinations.
  // They must not hide a funded source when opening the picker without a selection.
  const candidates = requestedBuy ? list.filter(x => spl(x.asset) !== spl(requestedBuy.asset)) : list;
  const sell = list.find(x => x.asset.mint === from)
    ?? candidates.find(x => x.raw !== "0")
    ?? candidates.find(x => x.totalRaw !== undefined && x.totalRaw !== "0")
    ?? candidates[0]
    ?? list[0]!;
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
  if (sell.sourceProblem) return { problem: sell.sourceProblem };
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
  if (!U64Schema.safeParse(raw).success || BigInt(raw) > BigInt(sell.raw)) return {
    problem: sell.account ? "This exceeds the associated account balance." : "This exceeds the vault balance.",
  };
  return { raw };
}

export interface SwapInput {
  multisig: Address;
  vaultIndex: number;
  vault: Address;
  sellBalance: U64;
  sellAccount?: SellAccount;
  sell: AssetRef;
  buy: AssetRef;
  raw: U64;
  slippage: number;
  /** Exact non-preset option currently selected from a reviewed draft. */
  draftSlippage?: number;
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
