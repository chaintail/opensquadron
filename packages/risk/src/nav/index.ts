import type { Address, Exact, ExposureLine, PerpPosition, SquadronSnapshot, U64, ValuedBalance } from "@opensquadron/contracts";
import { abs, add, compare, fromRaw, multiply, negate, normalize, divide, subtract, sum, toRaw } from "../exact/index.ts";

type BetaMap = Readonly<Record<string, { asset: string; beta: Exact }>>;
type Precision = Parameters<typeof divide>[2];
const precision = { places: 8, rounding: "halfEven" } as const;

/** Return the oldest substantiated observation. A recent fetch cannot renew a stale publication. */
export function checkedTreasuryTime(
  reading: { observedAt: number; sourceAt?: number; stale?: boolean }, now: number, maxAgeMs = 60_000,
): number {
  const at = reading.sourceAt === undefined ? reading.observedAt : reading.sourceAt;
  if (reading.stale || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 || !Number.isSafeInteger(now)
    || ![at, reading.observedAt].every(t => Number.isSafeInteger(t) && t > 0 && t <= now && BigInt(now) - BigInt(t) <= BigInt(maxAgeMs))) {
    throw new Error("Expired or invalid treasury evidence");
  }
  return at < reading.observedAt ? at : reading.observedAt;
}

/**
 * Values raw units at the supplied reading; its source, timestamps, endpoint and stale bit survive.
 * Missing prices leave value unknown, including zero holdings. Existing derived figures are discarded.
 */
export function valueBalance(balance: ValuedBalance): ValuedBalance {
  const { valueUsd: _value, sharePct: _share, liquidityAdjustedUsd: _liquid, ...input } = balance;
  const amount = fromRaw(input.amount, input.asset.decimals);
  if (!input.price) return input;
  if (compare(input.price.value, "0") < 0) throw new RangeError("Asset price cannot be negative");
  return { ...input, valueUsd: multiply(amount, input.price.value) };
}

function value(balance: ValuedBalance): Exact {
  if (balance.valueUsd === undefined) throw new RangeError(`Missing valuation for ${balance.asset.mint}`);
  return normalize(balance.valueUsd);
}

/**
 * Sums valued vault assets and venue equity exactly once. Venue rows represent account equity
 * after PnL and liabilities, not position notional. Unpriced assets fail instead of understating NAV.
 */
export function calculateNav(balances: readonly ValuedBalance[]): Exact {
  return sum(balances.map(value));
}

/**
 * Phoenix and Percolator can share a settled margin account across markets. Collateral
 * belongs to the account and funding to each leg. Jupiter positions have distinct accounts.
 * A potential closing fee has not accrued. Missing fee data needs reported equity.
 */
export function calculateVenueEquity(positions: readonly PerpPosition[]) {
  const accounts = new Map<string, PerpPosition[]>();
  for (const p of positions) {
    if (p.pending && p.pending.state !== "filled") throw new Error("Unresolved position settlement");
    if (!p.symbol || [p.markPrice, p.notionalUsd, p.sizeBase].some(x => compare(x, "0") <= 0)) throw new Error("Incomplete position");
    if (p.venue === "jupiter" && (compare(p.collateralUsd, "0") < 0 || compare(p.accruedFeesUsd ?? "0", "0") < 0)) {
      throw new Error("Invalid Jupiter fees or collateral");
    }
    const rows = accounts.get(p.account) ?? [];
    if (rows.some(r => (p.venue !== "phoenix" && p.venue !== "percolator") || r.venue !== p.venue || r.owner !== p.owner
      || compare(r.collateralUsd, p.collateralUsd) !== 0 || r.symbol === p.symbol)) throw new Error("Conflicting margin account");
    rows.push(p);
    accounts.set(p.account, rows);
  }
  let heldAtVenuesUsd = "0";
  let collateralUsd = "0";
  for (const rows of accounts.values()) {
    const collateral = rows[0]!.collateralUsd;
    const reported = rows.flatMap(r => r.equityUsd === undefined ? [] : [r.equityUsd]);
    const computed = rows.every(r => r.accruedFeesUsd !== undefined)
      ? add(collateral, sum(rows.map(r => subtract(r.unrealizedPnlUsd, r.accruedFeesUsd!)))) : undefined;
    const equity = computed ?? reported[0];
    if (equity === undefined || reported.some(x => compare(x, equity) !== 0)) throw new Error("Missing or inconsistent account equity");
    heldAtVenuesUsd = add(heldAtVenuesUsd, equity);
    collateralUsd = add(collateralUsd, collateral);
  }
  return { heldAtVenuesUsd, collateralUsd };
}

/** Idle quote collateral from a verified Phoenix trader, separate from vault tokens and active positions. */
export interface IdleVenueEquity {
  readonly venue: "phoenix";
  readonly owner: Address;
  readonly account: Address;
  readonly slot: number;
  readonly observedAt: number;
  readonly amount: U64;
  readonly valueUsd: Exact;
}

type TreasurySnapshot = Pick<SquadronSnapshot, "vaults"> & Partial<Pick<SquadronSnapshot, "slot">>;

/** The Phoenix adapter verifies the trader PDA. An idle account and an active leg cannot both own its margin. */
function idleMargin(snapshot: TreasurySnapshot, positions: readonly PerpPosition[], rows: readonly IdleVenueEquity[], at: number) {
  const accounts = new Set(positions.map(position => position.account));
  const owners = new Set(positions.filter(position => position.venue === "phoenix").map(position => position.owner));
  const floor = snapshot.slot ?? 0;
  let equity = "0", collateral = "0";
  for (const row of rows) {
    if (row.venue !== "phoenix" || !row.account || !snapshot.vaults.some(v => v.address === row.owner) ||
        snapshot.vaults.some(v => v.address === row.account) || accounts.has(row.account) || owners.has(row.owner)) {
      throw new Error("Conflicting or unknown idle Phoenix margin account");
    }
    if (!Number.isSafeInteger(floor) || floor < 0 || !Number.isSafeInteger(row.slot) || row.slot < floor) {
      throw new Error("Idle Phoenix margin predates the treasury snapshot");
    }
    checkedTreasuryTime(row, at);
    const positive = fromRaw(row.amount, 6);
    const debt = compare(row.valueUsd, "0") < 0;
    if (compare(positive, debt ? "0" : row.valueUsd) !== 0 ||
        (debt && compare(fromRaw(toRaw(abs(row.valueUsd), 6, "towardZero"), 6), abs(row.valueUsd)) !== 0)) {
      throw new Error("Inconsistent six-decimal Phoenix margin");
    }
    accounts.add(row.account);
    owners.add(row.owner);
    equity = add(equity, row.valueUsd);
    collateral = add(collateral, positive);
  }
  return { equity, collateral };
}

/** Reprice all vault holdings and use total net equity as the denominator for every market. */
export function calculateTreasuryValuation(
  snapshot: TreasurySnapshot, holdings: readonly ValuedBalance[], positions: readonly PerpPosition[],
  at: number, betaMap: BetaMap = {}, options: Precision = precision,
  idleEquity: readonly IdleVenueEquity[] = [],
) {
  const balances = holdings.map(valueBalance);
  for (const b of balances) {
    if (b.holder !== "vault" || !snapshot.vaults.some(v => v.index === b.vaultIndex && v.address === b.owner)) {
      throw new Error("Expected holdings from a squadron vault");
    }
    if (!b.price || compare(b.price.value, "0") <= 0) throw new Error("Fresh positive prices are required");
    checkedTreasuryTime(b.price, at);
  }
  if (positions.some(p => !snapshot.vaults.some(v => v.address === p.owner))) throw new Error("Position owner mismatch");
  const active = calculateVenueEquity(positions);
  const idle = idleMargin(snapshot, positions, idleEquity, at);
  const heldAtVenuesUsd = add(active.heldAtVenuesUsd, idle.equity);
  const collateralUsd = add(active.collateralUsd, idle.collateral);
  const navUsd = add(calculateNav(balances), heldAtVenuesUsd);
  if (compare(navUsd, "0") < 0) throw new Error("Treasury equity is negative");
  const exposure = exposureAtNav(balances, positions, navUsd, betaMap, options);
  return { balances, heldAtVenuesUsd, collateralUsd, navUsd, exposure };
}

/**
 * Beta mappings are keyed by verified mint, never display symbol. A staked-SOL row maps to
 * { asset: "SOL", beta: "1" }; beta is return sensitivity on USD value, not SOL per staking token.
 * The supplied staking-token price already includes its redemption ratio. Unmapped mints stay separate.
 *
 * Positions must describe filled holdings; pending order sizes are not holdings. Venue collateral
 * is supplied through equity balance rows, so collateral and unrealised PnL are never added again.
 * Gross sums individual absolute legs before netting, including offsetting longs and shorts.
 */
export function calculateExposure(
  balances: readonly ValuedBalance[],
  positions: readonly PerpPosition[],
  betaMap: BetaMap = {},
  options: Precision = precision,
): ExposureLine[] {
  return exposureAtNav(balances, positions, calculateNav(balances), betaMap, options);
}

function exposureAtNav(
  balances: readonly ValuedBalance[], positions: readonly PerpPosition[], nav: Exact, betaMap: BetaMap, options: Precision,
): ExposureLine[] {
  if (compare(nav, "0") <= 0 && (balances.length > 0 || positions.length > 0)) {
    throw new RangeError("Exposure shares require positive NAV");
  }
  const lines = new Map<string, ExposureLine>();
  function line(asset: string): ExposureLine {
    if (!asset) throw new TypeError("Exposure asset cannot be empty");
    let entry = lines.get(asset);
    if (!entry) {
      entry = { asset, spotUsd: "0", perpUsd: "0", netUsd: "0", grossUsd: "0", navSharePct: "0" };
      lines.set(asset, entry);
    }
    return entry;
  }
  for (const balance of balances) {
    const mapping = Object.hasOwn(betaMap, balance.asset.mint) ? betaMap[balance.asset.mint] : undefined;
    const beta = mapping?.beta ?? "1";
    if (compare(beta, "0") < 0) throw new RangeError("Asset beta cannot be negative");
    const amount = multiply(value(balance), beta);
    const entry = line(mapping?.asset ?? balance.asset.mint);
    entry.spotUsd = add(entry.spotUsd, amount);
    entry.grossUsd = add(entry.grossUsd, abs(amount));
  }
  for (const position of positions) {
    if (compare(position.notionalUsd, "0") < 0) throw new RangeError("Position notional cannot be negative");
    if (position.side !== "long" && position.side !== "short") throw new TypeError("Invalid position side");
    const amount = position.side === "short" ? negate(position.notionalUsd) : normalize(position.notionalUsd);
    const entry = line(position.symbol);
    entry.perpUsd = add(entry.perpUsd, amount);
    entry.grossUsd = add(entry.grossUsd, abs(amount));
  }
  return [...lines.values()].sort((a, b) => a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0).map((entry) => {
    const netUsd = add(entry.spotUsd, entry.perpUsd);
    return { ...entry, netUsd, navSharePct: divide(multiply(netUsd, "100"), nav, options) };
  });
}
