/**
 * How the tools name options and write their one-line summaries. The model sees an option's id and summary
 * only, so the summary carries every figure a signer needs to judge it.
 */
import type { AssetRef, Exact } from "@opensquadron/contracts";
import { OPTION_ID_PATTERN } from "@opensquadron/contracts/agentic";
import { quantize } from "@opensquadron/risk";
import { USD_PLACES } from "./exact.ts";

const SUMMARY_MAX = 280;
const ID_MAX = 64;
const ID = new RegExp(OPTION_ID_PATTERN);

/** An option id from its parts: lowercase, `.`-joined, other characters as `-`, at most 64 characters. */
export function optionId(...parts: string[]): string {
  const id = parts.map((p) => p.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")).join(".").slice(0, ID_MAX);
  if (!ID.test(id)) throw new RangeError(`Option id ${JSON.stringify(id)} does not match ${OPTION_ID_PATTERN}`);
  return id;
}

/** A summary cut to the contract's 280 characters. */
export function summaryLine(text: string): string {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`;
}

/** A USD figure to the cent. */
export function usd(value: Exact): string {
  return quantize(value, { places: USD_PLACES, rounding: "halfEven" });
}

/** The asset's symbol, or its mint shortened to its ends. */
export function assetLabel(asset: AssetRef): string {
  if (asset.symbol) return asset.symbol;
  return asset.mint.length > 10 ? `${asset.mint.slice(0, 4)}…${asset.mint.slice(-4)}` : asset.mint;
}
