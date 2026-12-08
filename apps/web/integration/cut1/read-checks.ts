/**
 * Pure helpers behind three driver checks, kept free of Playwright and RPC so the offline suite
 * (`read-checks.test.ts`) can exercise them:
 * - S19: one test-id format for a position row, shared by read mode and live mode, and the
 *   account-set comparison between the rows the site rendered and the chain truth.
 * - S05: the expected "Net SOL exposure": vault SOL plus signed SOL-perp position sizes.
 * - Preflight: a bounded retry of a READ-ONLY chain read while the venue's oracle is stale.
 */
import type { Exact, PerpMarket, PerpPosition } from "@opensquadron/contracts";
import { abs, add, compare, negate, normalize, subtract } from "@opensquadron/risk";

// ---- S19 positions ----

const ROW_PREFIX = "s19-row-";
/** A Solana address (base58, 32 to 44 characters): no hyphen, so suffixed ids (`-owner`, `-health`, `-state`) never match. */
const ROW_ID = /^s19-row-([1-9A-HJ-NP-Za-km-z]{32,44})$/;

/** The test id S19 puts on a position row (`tr` on wide screens, `article` on narrow ones). */
export function s19RowTestId(account: string): string {
  return `${ROW_PREFIX}${account}`;
}

/** The position account a row test id names, or null for sub-element ids such as `s19-row-<account>-owner`. */
export function positionAccountFromRowTestId(testId: string): string | null {
  const m = ROW_ID.exec(testId);
  return m ? m[1]! : null;
}

export interface S19AccountComparison {
  readonly siteAccounts: readonly string[];
  readonly chainAccounts: readonly string[];
  /** On chain, not rendered. */
  readonly missing: readonly string[];
  /** Rendered, not on chain. */
  readonly extra: readonly string[];
  /** Rendered more than once. */
  readonly duplicated: readonly string[];
  readonly mismatches: readonly string[];
}

/**
 * Compares the position accounts named by the rendered row test ids with the chain truth's position
 * accounts, by exact address. `rowTestIds` are every `s19-row-*` id found in the loaded, non-skeleton
 * view; sub-element ids are ignored.
 */
export function compareS19Accounts(rowTestIds: readonly string[], chainAccounts: readonly string[]): S19AccountComparison {
  const siteAccounts = rowTestIds.map(positionAccountFromRowTestId).filter((a): a is string => a !== null);
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const a of siteAccounts) {
    if (seen.has(a)) duplicated.add(a);
    seen.add(a);
  }
  const chain = new Set(chainAccounts);
  const missing = [...chain].filter((a) => !seen.has(a));
  const extra = [...seen].filter((a) => !chain.has(a));
  const mismatches = [
    ...missing.map((a) => `position ${a} is open on chain but has no row on S19`),
    ...extra.map((a) => `S19 shows position ${a} which is not open on chain`),
    ...[...duplicated].map((a) => `S19 shows position ${a} more than once`),
  ];
  return { siteAccounts, chainAccounts: [...chain], missing, extra, duplicated: [...duplicated], mismatches };
}

// ---- S05 net SOL exposure ----

/** Tolerance in SOL for the displayed 4-decimal figure: the one the driver used before for rounding. */
export const NET_SOL_TOLERANCE: Exact = "0.001";

/** Vault SOL plus every SOL perp position's base size, short negative and long positive. */
export function expectedNetSolExposure(vaultSol: Exact, positions: readonly Pick<PerpPosition, "symbol" | "side" | "sizeBase">[]): Exact {
  let net = normalize(vaultSol);
  for (const p of positions) {
    if (p.symbol !== "SOL") continue;
    net = add(net, p.side === "short" ? negate(p.sizeBase) : normalize(p.sizeBase));
  }
  return net;
}

/** The first signed number in displayed text (accepts `-` and the typographic minus `−`, ignores `,` grouping). */
export function parseSignedDisplayedNumber(text: string): Exact | null {
  const m = text.replace(/ /g, " ").match(/([-−]?)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
  if (!m) return null;
  const body = m[2]!.replace(/,/g, "");
  return m[1] ? negate(body) : normalize(body);
}

export interface NetSolCheck {
  readonly expected: Exact;
  readonly site: Exact | null;
  readonly ok: boolean;
}

/** The site's net SOL figure matches when it is within `NET_SOL_TOLERANCE` of `expectedNetSolExposure`. */
export function checkNetSolExposure(
  siteText: string,
  vaultSol: Exact,
  positions: readonly Pick<PerpPosition, "symbol" | "side" | "sizeBase">[],
): NetSolCheck {
  const expected = expectedNetSolExposure(vaultSol, positions);
  const site = parseSignedDisplayedNumber(siteText);
  const ok = site !== null && compare(abs(subtract(site, expected)), NET_SOL_TOLERANCE) <= 0;
  return { expected, site, ok };
}

// ---- Preflight oracle retry ----

/** The message `@opensquadron/venue-jupiter` throws when an oracle reading is older than the venue allows. */
export const JUPITER_STALE_ORACLE_MESSAGE = "Oracle price is stale";

/** A stale-oracle failure, with the oldest oracle age the same read exposed (null when it exposed none). */
export class OracleStaleError extends Error {
  readonly ageSec: number | null;
  constructor(ageSec: number | null) {
    super(ageSec === null ? JUPITER_STALE_ORACLE_MESSAGE : `${JUPITER_STALE_ORACLE_MESSAGE} (oracle age ${ageSec} s)`);
    this.name = "OracleStaleError";
    this.ageSec = ageSec;
  }
}

export function isOracleStaleError(e: unknown): boolean {
  return e instanceof OracleStaleError || (e instanceof Error && e.message === JUPITER_STALE_ORACLE_MESSAGE);
}

/**
 * The oldest oracle age, in whole seconds at `nowMs`, among the readings a market read exposes for a SOL
 * short: the SOL mark and the short sides' collateral marks. Null when no reading carries `sourceAt`.
 */
export function oracleAgeSec(market: Pick<PerpMarket, "mark" | "sides">, nowMs: number): number | null {
  const readings = [market.mark, ...(market.sides ?? []).filter((s) => s.side === "short").map((s) => s.carryAprPct)];
  const ages = readings.flatMap((r) => (typeof r.sourceAt === "number" ? [nowMs - r.sourceAt] : []));
  if (ages.length === 0) return null;
  return Math.max(0, Math.floor(Math.max(...ages) / 1000));
}

export const ORACLE_RETRY_ATTEMPTS = 6;
export const ORACLE_RETRY_DELAY_MS = 5_000;

export interface OracleRetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (attempt: number, error: unknown) => void;
}

/**
 * Runs `read` (a fresh, read-only chain read on every call) and repeats it while it fails with a stale
 * oracle: at most `attempts` calls, `delayMs` apart. Any other error is thrown at once. Never wrap a
 * signing or sending action in this.
 */
export async function withOracleStaleRetry<T>(read: () => Promise<T>, options: OracleRetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? ORACLE_RETRY_ATTEMPTS;
  const delayMs = options.delayMs ?? ORACLE_RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await read();
    } catch (e) {
      if (!isOracleStaleError(e)) throw e;
      last = e;
      if (attempt < attempts) {
        options.onRetry?.(attempt, e);
        await sleep(delayMs);
      }
    }
  }
  const ageSec = last instanceof OracleStaleError ? last.ageSec : null;
  const waitedSec = Math.round(((attempts - 1) * delayMs) / 1000);
  const tries = `${attempts} attempts ${Math.round(delayMs / 1000)} s apart`;
  throw new Error(
    ageSec !== null
      ? `oracle stale for ${ageSec} s after ${tries}`
      : `oracle stale for at least ${waitedSec} s after ${tries} (the reader did not expose the oracle age)`,
  );
}
