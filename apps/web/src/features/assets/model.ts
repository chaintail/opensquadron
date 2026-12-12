/**
 * What S06 shows, derived from the data hooks' results. Pure and exact: amounts are raw integer
 * strings summed as BigInt, money is exact decimal strings, rounding is named at each call.
 * Nothing here reads a clock, a provider or the DOM.
 */
import type { Address, Exact, PerpPosition, Reading, Source, SquadronSnapshot, UnixMs, ValuedBalance, VenueId } from "@opensquadron/contracts";
import { compare, divide, multiply, sum } from "@opensquadron/risk";
import { NBSP, decimalParts, percent, rawToExact, tokenFromRaw, tokenPlaces, usd } from "@opensquadron/ui-web";
import { isAddress, shortAddress } from "../../app/address.ts";
import { verifiedSymbol, verifiedToken, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";

export type Selection = "all" | number;

/** After this age a reading is old and its chip asks for a second look. */
export const FRESH_MS: Record<Source, number> = {
  pyth: 60_000,
  jupiter: 60_000,
  chain: 60_000,
  percolator: 60_000,
  phoenix: 60_000,
  coingecko: 300_000,
  cmc: 300_000,
};

export const VENUE_NAMES: Record<VenueId, string> = {
  jupiter: "Jupiter Perps",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

export interface VaultOption {
  index: number;
  address: Address;
  label: string;
}

/** Distinguish duplicate names and the reserved aggregate label, including in the receive sheet. */
export function vaultOptions(snapshot: Pick<SquadronSnapshot, "vaults">): VaultOption[] {
  const count = new Map([["all vaults", 1]]);
  const options = snapshot.vaults.map(({ index, address, name }) => {
    const label = name?.trim() || `Vault${NBSP}${index}`;
    const folded = label.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
    count.set(folded, (count.get(folded) ?? 0) + 1);
    return { index, address, label, folded };
  });
  return options.sort((a, b) => a.index - b.index).map(({ index, address, label, folded }) => ({
    index, address, label: count.get(folded)! > 1 ? `#${index} · ${label}` : label,
  }));
}

/** A missing query opens the first vault. An explicit, unavailable vault never silently changes. */
export function resolveSelection(raw: string | null, vaults: readonly VaultOption[]): Selection | null {
  if (raw === null) return vaults[0]?.index ?? null;
  if (raw === "all") return "all";
  if (!/^(0|[1-9][0-9]{0,2})$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 255 && vaults.some((v) => v.index === n) ? n : null;
}

export function validVaults(vaults: readonly VaultOption[]): boolean {
  return vaults.every((v) => Number.isInteger(v.index) && v.index >= 0 && v.index <= 255 && isAddress(v.address))
    && new Set(vaults.map((v) => v.index)).size === vaults.length
    && new Set(vaults.map((v) => v.address)).size === vaults.length;
}

/** A route gets a vault and mint, never a rounded amount or an untrusted symbol. */
export function actionUrl(multisig: string, action: "send" | "swap", vault: number, mint: string): string {
  const query = new URLSearchParams({ vault: String(vault), [action === "send" ? "mint" : "from"]: mint });
  return `/s/${encodeURIComponent(multisig)}/${action}?${query.toString()}`;
}

const inSelection = (selection: Selection, vaultIndex: number) => selection === "all" || selection === vaultIndex;

export interface AssetRow {
  key: string;
  decimals: number;
  symbol: string;
  name?: string;
  unknown?: boolean;
  amount: Exact;
  sources: { index: number; amount: Exact; accounts: number }[];
  /** "1.9976 SOL" with a no-break space. */
  amountText: string;
  reading?: Reading<Exact>;
  priceText?: string;
  valueUsd?: Exact;
  valueText: string;
  share?: Exact;
  shareText: string;
}

export interface Holdings {
  rows: AssetRow[];
  unpriced: number;
  total: Exact;
  totalText: string;
}

function priceText(value: Exact): string {
  if (compare(value, "0") !== 0 && compare(value, "0.01") < 0 && compare(value, "-0.01") > 0) {
    const p = decimalParts(value, 6, "halfEven");
    if (!p.negative && /^0+$/.test(p.fraction)) return "<$0.000001";
    const fraction = p.fraction.replace(/0+$/, "").padEnd(2, "0");
    return `${p.negative ? "−" : ""}$${p.whole}.${fraction}`;
  }
  return usd(value, "halfEven");
}

/** A stale balance from a different snapshot must not get a transfer or receive link. */
export function matchingBalances(balances: readonly ValuedBalance[], vaults: readonly VaultOption[]): boolean {
  const owners = new Map(vaults.map((v) => [v.index, v.address]));
  const decimals = new Map<string, number>([["SOL", 9]]);
  return balances.every((b) => {
    if (b.holder !== "vault") return true;
    const { mint, decimals: places } = b.asset;
    if (owners.get(b.vaultIndex) !== b.owner || (mint !== "SOL" && !isAddress(mint))) return false;
    if (!Number.isInteger(places) || places < 0 || places > 255 || (decimals.has(mint) && decimals.get(mint) !== places)) return false;
    decimals.set(mint, places);
    return /^(0|[1-9][0-9]{0,19})$/.test(b.amount) && BigInt(b.amount) <= 0xffff_ffff_ffff_ffffn;
  });
}

/** Preserve positive dust even when display rounding would hide it. */
function shownAmount(raw: string, decimals: number, symbol: string): string {
  // Match Overview for native SOL and retain conservative SPL quantity displays.
  const text = tokenFromRaw(raw, decimals, symbol, symbol === "SOL" ? "halfEven" : "towardZero");
  if (raw === "0" || !/^0(\.0+)?$/.test(splitUnit(text).number)) return text;
  const places = tokenPlaces(symbol, decimals);
  return `<${places ? "0." + "0".repeat(places - 1) + "1" : "1"}${NBSP}${symbol}`;
}

export function moneyText(value: Exact): string {
  const text = usd(value, "halfEven");
  return text === "$0.00" && compare(value, "0") > 0 ? "<$0.01" : text;
}

/** Group token accounts per mint, then per vault. Every contributor must be priced to show a value. */
export function holdings(balances: readonly ValuedBalance[], selection: Selection): Holdings {
  const byAsset = new Map<string, ValuedBalance[]>();
  for (const b of balances) {
    if (b.holder !== "vault" || !inSelection(selection, b.vaultIndex) || b.amount === "0") continue;
    const list = byAsset.get(b.asset.mint) ?? [];
    list.push(b);
    byAsset.set(b.asset.mint, list);
  }

  const drafts = [...byAsset.entries()].map(([mint, list]) => {
    const { decimals } = list[0]!.asset;
    const verified = verifiedSymbol(mint, decimals);
    const symbol = verified ? mint === WRAPPED_SOL_MINT ? "wSOL" : verified : shortAddress(mint);
    const name = verified ? verifiedToken(mint)?.name : "Unknown token";
    const byVault = new Map<number, { raw: bigint; accounts: number }>();
    let raw = 0n;
    for (const b of list) {
      const amount = BigInt(b.amount);
      raw += amount;
      const source = byVault.get(b.vaultIndex) ?? { raw: 0n, accounts: 0 };
      source.raw += amount;
      source.accounts++;
      byVault.set(b.vaultIndex, source);
    }
    const sources = [...byVault.entries()].sort(([a], [b]) => a - b)
      .map(([index, source]) => ({ index, amount: rawToExact(source.raw.toString(), decimals), accounts: source.accounts }));
    const quoted = list.every((b) => b.price !== undefined && b.valueUsd !== undefined);
    // Never hide a stale constituent behind a newer quote when aggregating.
    const reading = quoted ? list.map((b) => b.price!).sort((a, b) => {
      if (a.stale !== b.stale) return a.stale ? -1 : 1;
      return (a.sourceAt ?? a.observedAt) + FRESH_MS[a.source] - ((b.sourceAt ?? b.observedAt) + FRESH_MS[b.source]);
    })[0] : undefined;
    const valueUsd = quoted ? sum(list.map((b) => b.valueUsd!)) : undefined;
    return { mint, symbol, name, verified, raw: raw.toString(), decimals, sources, reading, valueUsd };
  });

  drafts.sort((a, b) => {
    if (a.valueUsd === undefined || b.valueUsd === undefined) return a.valueUsd === b.valueUsd ? 0 : a.valueUsd === undefined ? 1 : -1;
    return compare(b.valueUsd, a.valueUsd);
  });

  const values = drafts.flatMap((d) => (d.valueUsd === undefined ? [] : [d.valueUsd]));
  const total = sum(values);
  const unpriced = drafts.length - values.length;
  const rows = drafts.map((d): AssetRow => {
    // A portfolio-wide share from the API has a different denominator.
    const share = unpriced || d.valueUsd === undefined || compare(total, "0") <= 0 ? undefined
      : divide(multiply(d.valueUsd, "100"), total, { places: 1, rounding: "halfEven" });
    return {
      key: d.mint,
      decimals: d.decimals,
      symbol: d.symbol,
      name: d.name,
      unknown: !d.verified,
      amount: rawToExact(d.raw, d.decimals),
      sources: d.sources,
      amountText: shownAmount(d.raw, d.decimals, d.symbol),
      ...(d.reading === undefined ? {} : { reading: d.reading, priceText: priceText(d.reading.value) }),
      ...(d.valueUsd === undefined ? {} : { valueUsd: d.valueUsd }),
      valueText: d.valueUsd === undefined ? "—" : moneyText(d.valueUsd),
      ...(share === undefined ? {} : { share }),
      shareText: share === undefined ? "—" : percent(share, 1, "halfEven"),
    };
  });
  return { rows, total, unpriced, totalText: values.length === 0 && unpriced > 0 ? "—" : moneyText(total) };
}

export interface VenueRow {
  key: string;
  venue: VenueId;
  name: string;
  /** The key the venue knows the vault by. */
  account: Address;
  equity: Exact | undefined;
  equityText: string;
  pnl: Exact | undefined;
  pnlText: string;
  /** −1, 0 or 1, for the colour. */
  pnlSign: -1 | 0 | 1;
}

export interface VenueRows {
  rows: VenueRow[];
  total: Exact | undefined;
  totalText: string;
}

/**
 * One row per venue account of the selection. Equity is what the venue holds for the vault: the
 * balance read from the venue, else collateral plus unrealised profit of its positions.
 */
export function venueRows(
  balances: readonly ValuedBalance[],
  positions: readonly PerpPosition[],
  snapshot: Pick<SquadronSnapshot, "vaults">,
  selection: Selection,
): VenueRows {
  const vaultOf = (owner: Address) => snapshot.vaults.find((v) => v.address === owner)?.index;
  const accounts = new Map<string, { venue: VenueId; owner: Address; equity: Exact[]; held: (Exact | undefined)[]; pnl: Exact[] }>();
  const entry = (venue: VenueId, owner: Address) => {
    const key = `${venue}:${owner}`;
    const e = accounts.get(key) ?? { venue, owner, equity: [], held: [], pnl: [] };
    accounts.set(key, e);
    return e;
  };
  for (const b of balances) {
    if (b.holder === "vault" || !inSelection(selection, b.vaultIndex)) continue;
    entry(b.holder, b.owner).held.push(b.valueUsd);
  }
  for (const p of positions) {
    const vaultIndex = vaultOf(p.owner);
    if (vaultIndex === undefined || !inSelection(selection, vaultIndex)) continue;
    const e = entry(p.venue, p.owner);
    e.equity.push(sum([p.collateralUsd, p.unrealizedPnlUsd]));
    e.pnl.push(p.unrealizedPnlUsd);
  }
  const rows = [...accounts.entries()]
    .map(([key, e]): VenueRow => {
      const equity = e.held.length > 0 && e.held.every((v): v is Exact => v !== undefined)
        ? sum(e.held)
        : e.equity.length > 0 ? sum(e.equity) : undefined;
      const pnl = e.pnl.length > 0 ? sum(e.pnl) : undefined;
      return {
        key,
        venue: e.venue,
        name: VENUE_NAMES[e.venue],
        account: e.owner,
        equity,
        equityText: equity === undefined ? "—" : moneyText(equity),
        pnl,
        pnlText: pnl === undefined ? "—" : usd(pnl, "halfEven", "always"),
        pnlSign: pnl === undefined ? 0 : compare(pnl, "0"),
      };
    })
    .sort((a, b) => {
      if (a.equity === undefined || b.equity === undefined) return a.equity === b.equity ? 0 : a.equity === undefined ? 1 : -1;
      return compare(b.equity, a.equity);
    });
  const values = rows.map((r) => r.equity);
  const total = values.every((v): v is Exact => v !== undefined) ? sum(values) : undefined;
  return { rows, total, totalText: total === undefined ? "—" : moneyText(total) };
}

/** Whether a reading is old: marked stale, or past its source's freshness limit. */
export function isOld(reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">, now: UnixMs): boolean {
  const at = reading.sourceAt ?? reading.observedAt;
  return reading.stale || Math.max(0, now - at) > FRESH_MS[reading.source];
}

/** The address in groups of four, for reading it aloud and checking it by eye. */
export function addressGroups(address: Address): string[] {
  return address.match(/.{1,4}/g) ?? [];
}

/** Splits "1.9976 SOL" at its no-break space into number and unit. */
export function splitUnit(text: string): { number: string; unit: string } {
  const at = text.lastIndexOf(NBSP);
  return at < 0 ? { number: text, unit: "" } : { number: text.slice(0, at), unit: text.slice(at + 1) };
}
