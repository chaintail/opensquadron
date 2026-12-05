/**
 * Offline tests for the read-walk checks: S19 account-set comparison, S05 net SOL expectation, and
 * the bounded stale-oracle retry of read-only preflight reads. No browser, no RPC.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PerpMarket } from "@opensquadron/contracts";
import {
  checkNetSolExposure,
  compareS19Accounts,
  expectedNetSolExposure,
  JUPITER_STALE_ORACLE_MESSAGE,
  OracleStaleError,
  oracleAgeSec,
  parseSignedDisplayedNumber,
  positionAccountFromRowTestId,
  s19RowTestId,
  withOracleStaleRetry,
} from "./read-checks.ts";

// From the failed read walk (report-read.json, rehearsal squadron with an open Jupiter short).
const POS = "CpGsyjyWLLP9FsTrAQz6EzrQi9QueLvAF8czSG2QUojX";
const OTHER = "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE";
const VAULT_SOL = "0.515779659";
const SHORT = { symbol: "SOL", side: "short" as const, sizeBase: "0.25770691557510925" };

test("S19: one row id per position, sub-element ids ignored, live and read use the same id", () => {
  assert.equal(s19RowTestId(POS), `s19-row-${POS}`);
  assert.equal(positionAccountFromRowTestId(s19RowTestId(POS)), POS);
  for (const suffix of ["-owner", "-health", "-state"]) {
    assert.equal(positionAccountFromRowTestId(`s19-row-${POS}${suffix}`), null);
  }
  assert.equal(positionAccountFromRowTestId("s19-venue-jupiter"), null);
});

test("S19: the walk's real rows (row + owner + health + state ids) match the one chain position", () => {
  const ids = [`s19-row-${POS}`, `s19-row-${POS}-health`, `s19-row-${POS}-owner`, `s19-row-${POS}-state`];
  const r = compareS19Accounts(ids, [POS]);
  assert.deepEqual(r.siteAccounts, [POS]);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.extra, []);
  assert.deepEqual(r.mismatches, []);
});

test("S19: missing, extra and duplicated accounts are reported by address", () => {
  const r = compareS19Accounts([`s19-row-${OTHER}`, `s19-row-${OTHER}`], [POS]);
  assert.deepEqual(r.missing, [POS]);
  assert.deepEqual(r.extra, [OTHER]);
  assert.deepEqual(r.duplicated, [OTHER]);
  assert.equal(r.mismatches.length, 3);
  assert.ok(r.mismatches[0]!.includes(POS));
  assert.ok(r.mismatches[1]!.includes(OTHER));
  const none = compareS19Accounts([], []);
  assert.deepEqual(none.mismatches, []);
});

test("S05: net SOL = vault SOL + signed SOL perp sizes", () => {
  assert.equal(expectedNetSolExposure(VAULT_SOL, []), "0.515779659");
  assert.equal(expectedNetSolExposure(VAULT_SOL, [SHORT]), "0.25807274342489075");
  assert.equal(expectedNetSolExposure("1", [{ symbol: "SOL", side: "long", sizeBase: "0.5" }, { symbol: "BTC", side: "short", sizeBase: "9" }]), "1.5");
});

test("S05: the walk's 0.2586 SOL passes with the open short, the old vault-only figure fails", () => {
  const text = "Net SOL exposure0.2586 SOL24% of NAV";
  assert.equal(checkNetSolExposure(text, VAULT_SOL, [SHORT]).ok, true);
  assert.equal(checkNetSolExposure("Net SOL exposure0.5157 SOL", VAULT_SOL, [SHORT]).ok, false);
  assert.equal(checkNetSolExposure("Net SOL exposure0.5157 SOL", VAULT_SOL, []).ok, true);
  // Tolerance 0.001 SOL: 0.2591 is 0.00103 off.
  assert.equal(checkNetSolExposure("Net SOL exposure0.2591 SOL", VAULT_SOL, [SHORT]).ok, false);
});

test("S05: a negative net figure keeps its sign", () => {
  assert.equal(parseSignedDisplayedNumber("Net SOL exposure−0.1234 SOL"), "-0.1234");
  assert.equal(parseSignedDisplayedNumber("Net SOL exposure1,234.5 SOL"), "1234.5");
  assert.equal(checkNetSolExposure("Net SOL exposure−0.4843 SOL", "0.1", [{ symbol: "SOL", side: "short", sizeBase: "0.5843" }]).ok, true);
  assert.equal(checkNetSolExposure("Net SOL exposure0.4843 SOL", "0.1", [{ symbol: "SOL", side: "short", sizeBase: "0.5843" }]).ok, false);
});

function scripted<T>(script: Array<T | Error>): { read: () => Promise<T>; calls: () => number } {
  let n = 0;
  return {
    read: async () => {
      const step = script[Math.min(n, script.length - 1)]!;
      n += 1;
      if (step instanceof Error) throw step;
      return step;
    },
    calls: () => n,
  };
}

test("preflight: stale oracle is re-read, 5 s apart, until fresh", async () => {
  const sleeps: number[] = [];
  const r = scripted<string>([new Error(JUPITER_STALE_ORACLE_MESSAGE), new OracleStaleError(41), "truth"]);
  const out = await withOracleStaleRetry(r.read, { sleep: async (ms) => void sleeps.push(ms) });
  assert.equal(out, "truth");
  assert.equal(r.calls(), 3);
  assert.deepEqual(sleeps, [5000, 5000]);
});

test("preflight: still stale after 6 attempts fails with the oracle age", async () => {
  const sleeps: number[] = [];
  const r = scripted<string>([new OracleStaleError(70)]);
  await assert.rejects(withOracleStaleRetry(r.read, { sleep: async (ms) => void sleeps.push(ms) }), /^Error: oracle stale for 70 s after 6 attempts 5 s apart$/);
  assert.equal(r.calls(), 6);
  assert.equal(sleeps.length, 5);
  const plain = scripted<string>([new Error(JUPITER_STALE_ORACLE_MESSAGE)]);
  await assert.rejects(withOracleStaleRetry(plain.read, { sleep: async () => {} }), /oracle stale for at least 25 s after 6 attempts/);
});

test("preflight: any other error is not retried", async () => {
  const r = scripted<string>([new Error("Two-endpoint readVerified mismatch while reading rehearsal balances"), "truth"]);
  await assert.rejects(withOracleStaleRetry(r.read, { sleep: async () => {} }), /readVerified mismatch/);
  assert.equal(r.calls(), 1);
});

test("preflight: oracle age is the oldest SOL mark or short collateral reading", () => {
  const now = 1_000_000;
  const reading = (sourceAt?: number) => ({ value: "1", source: "jupiter", observedAt: now, stale: false, ...(sourceAt === undefined ? {} : { sourceAt }) });
  const market = {
    mark: reading(now - 12_400),
    sides: [
      { side: "long", carryAprPct: reading(now - 99_000) },
      { side: "short", carryAprPct: reading(now - 30_900) },
    ],
  } as unknown as PerpMarket;
  assert.equal(oracleAgeSec(market, now), 30);
  assert.equal(oracleAgeSec({ mark: reading(), sides: [] } as unknown as PerpMarket, now), null);
});
