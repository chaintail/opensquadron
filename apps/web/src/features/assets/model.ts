/**
 * What S06 shows, derived from the data hooks' results. Pure and exact: amounts are raw integer
 * strings summed as BigInt, money is exact decimal strings, rounding is named at each call.
 * Nothing here reads a clock, a provider or the DOM.
 */
import type { Address, Exact, PerpPosition, Reading, Source, SquadronSnapshot, UnixMs, ValuedBalance, VenueId } from "@opensquadron/contracts";
import { NBSP, compareExact, decimalParts, percent, shareOf, sumExact, tokenFromRaw, usd } from "@opensquadron/ui-web";
import { verifiedToken } from "../../data/live/tokens.ts";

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

/** "Vault 0" until the squadron names it. */
export function vaultOptions(snapshot: Pick<SquadronSnapshot, "vaults">): VaultOption[] {
  return snapshot.vaults
    .map((v) => ({ index: v.index, address: v.address, label: v.name?.trim() ? v.name : `Vault${NBSP}${v.index}` }))
    .sort((a, b) => a.index - b.index);
}

/** The selection a link or a stale choice resolves to: a vault that exists, else the first. */
export function resolveSelection(raw: string | null, vaults: readonly VaultOption[]): Selection {
  if (raw === "all") return "all";
  const n = raw === null || !/^[0-9]+$/.test(raw) ? Number.NaN : Number(raw);
  if (vaults.some((v) => v.index === n)) return n;
  return vaults[0]?.index ?? "all";
}

const inSelection = (selection: Selection, vaultIndex: number) => selection === "all" || selection === vaultIndex;

export interface AssetRow {
  key: string;
  symbol: string;
  name?: string;
  unknown?: boolean;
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
  total: Exact;
  totalText: string;
}

function priceText(value: Exact): string {
  if (compareExact(value, "0") !== 0 && compareExact(value, "0.01") < 0 && compareExact(value, "-0.01") > 0) {
    const p = decimalParts(value, 6, "halfEven");
    const fraction = p.fraction.replace(/0+$/, "").padEnd(2, "0");
    return `${p.negative ? "−" : ""}$${p.whole}.${fraction}`;
  }
  return usd(value, "halfEven");
}

/** Holdings of the selection, one row per asset (an asset in two vaults is one row), sorted by value. */
export function holdings(balances: readonly ValuedBalance[], selection: Selection): Holdings {
  const byAsset = new Map<string, { list: ValuedBalance[]; raw: bigint }>();
  for (const b of balances) {
    if (b.holder !== "vault" || !inSelection(selection, b.vaultIndex)) continue;
    const entry = byAsset.get(b.asset.mint) ?? { list: [], raw: 0n };
    entry.list.push(b);
    entry.raw += BigInt(b.amount);
    byAsset.set(b.asset.mint, entry);
  }

  const drafts = [...byAsset.entries()].map(([mint, { list, raw }]) => {
    const first = list[0] as ValuedBalance;
    const symbol = first.asset.symbol ?? `${mint.slice(0, 4)}…${mint.slice(-4)}`;
    // The newest reading speaks for the asset.
    const reading = list
      .map((b) => b.price)
      .filter((p): p is Reading<Exact> => p !== undefined)
      .sort((a, b) => b.observedAt - a.observedAt)[0];
    const values = list.map((b) => b.valueUsd);
    const priced = reading !== undefined && values.every((v): v is Exact => v !== undefined);
    const valueUsd = priced ? sumExact(values as Exact[]) : undefined;
    const reported = list.map((b) => b.sharePct);
    return { mint, symbol, first, raw, reading: priced ? reading : undefined, valueUsd, reported };
  });

  drafts.sort((a, b) => {
    if (a.valueUsd === undefined || b.valueUsd === undefined) return a.valueUsd === b.valueUsd ? 0 : a.valueUsd === undefined ? 1 : -1;
    return compareExact(b.valueUsd, a.valueUsd);
  });

  const total = sumExact(drafts.flatMap((d) => (d.valueUsd === undefined ? [] : [d.valueUsd])));
  // Shares as the server reports them when every priced row has one; otherwise of this list's total.
  const reportedAll = drafts.every((d) => d.valueUsd === undefined || d.reported.every((r) => r !== undefined));
  const rows = drafts.map((d): AssetRow => {
    const share = d.valueUsd === undefined ? undefined : reportedAll ? sumExact(d.reported as Exact[]) : shareOf(d.valueUsd, total);
    const unknown = d.first.asset.symbol === undefined;
    const knownName = verifiedToken(d.mint)?.name;
    const name = unknown ? "Unknown token" : knownName;
    return {
      key: d.mint,
      symbol: d.symbol,
      ...(name === undefined ? {} : { name }),
      ...(unknown ? { unknown: true } : {}),
      amountText: tokenFromRaw(d.raw.toString(), d.first.asset.decimals, d.symbol, "towardZero"),
      ...(d.reading === undefined ? {} : { reading: d.reading, priceText: priceText(d.reading.value) }),
      ...(d.valueUsd === undefined ? {} : { valueUsd: d.valueUsd }),
      valueText: d.valueUsd === undefined ? "—" : usd(d.valueUsd, "halfEven"),
      ...(share === undefined ? {} : { share }),
      shareText: share === undefined ? "—" : percent(share, 1, "halfEven"),
    };
  });
  return { rows, total, totalText: usd(total, "halfEven") };
}

export interface VenueRow {
  key: string;
  venue: VenueId;
  name: string;
  /** The key the venue knows the vault by. */
  account: Address;
  equity: Exact;
  equityText: string;
  pnl: Exact;
  pnlText: string;
  /** −1, 0 or 1, for the colour. */
  pnlSign: -1 | 0 | 1;
}

export interface VenueRows {
  rows: VenueRow[];
  total: Exact;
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
  const accounts = new Map<string, { venue: VenueId; owner: Address; equity: Exact[]; held: Exact[]; pnl: Exact[] }>();
  const entry = (venue: VenueId, owner: Address) => {
    const key = `${venue}:${owner}`;
    const e = accounts.get(key) ?? { venue, owner, equity: [], held: [], pnl: [] };
    accounts.set(key, e);
    return e;
  };
  for (const b of balances) {
    if (b.holder === "vault" || !inSelection(selection, b.vaultIndex) || b.valueUsd === undefined) continue;
    entry(b.holder, b.owner).held.push(b.valueUsd);
  }
  for (const p of positions) {
    const vaultIndex = vaultOf(p.owner);
    if (vaultIndex === undefined || !inSelection(selection, vaultIndex)) continue;
    const e = entry(p.venue, p.owner);
    e.equity.push(sumExact([p.collateralUsd, p.unrealizedPnlUsd]));
    e.pnl.push(p.unrealizedPnlUsd);
  }
  const rows = [...accounts.entries()]
    .map(([key, e]): VenueRow => {
      const equity = e.held.length > 0 ? sumExact(e.held) : sumExact(e.equity);
      const pnl = sumExact(e.pnl);
      return {
        key,
        venue: e.venue,
        name: VENUE_NAMES[e.venue],
        account: e.owner,
        equity,
        equityText: usd(equity, "halfEven"),
        pnl,
        pnlText: usd(pnl, "halfEven", "always"),
        pnlSign: compareExact(pnl, "0"),
      };
    })
    .sort((a, b) => compareExact(b.equity, a.equity));
  const total = sumExact(rows.map((r) => r.equity));
  return { rows, total, totalText: usd(total, "halfEven") };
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
