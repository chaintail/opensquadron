import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { accountGroups } from "../send/index.ts";
import { holdingPrices, holdings, matchingBalances, validVaults, resolveSelection, swapProblem, vaultOptions, venueRows } from "./model.ts";

const data = createFixtureData();
const balances = data.overview.balances;
const vaults = vaultOptions(data.snapshot);

test("comparisons follow held mints and observations in the selected vault, excluding venue balances and zeroes", () => {
  const local = structuredClone(balances);
  const reserve = local.find(b => b.holder === "vault" && b.vaultIndex === 1)!;
  reserve.price = { ...reserve.price!, source: "cmc", value: "0.96" };
  reserve.liquidityAdjustedUsd = "0";
  local.push({ ...local[0]!, vaultIndex: 1, owner: reserve.owner, amount: "0" });
  for (const b of local) if (b.holder !== "vault") b.price = { ...b.price!, source: "coingecko" };
  const forVault = (selection: 0 | 1 | "all") => holdingPrices(holdings(local, selection).rows, local, selection);
  const mint = reserve.asset.mint;
  assert.deepEqual(forVault(1).mints, [mint]);
  assert.equal(forVault(1).prices[mint]?.value, "0.96");
  assert.deepEqual(forVault(0).observed[mint]?.map(q => q.source), ["pyth"]);
  assert.deepEqual(forVault("all").observed[mint]?.map(q => q.source), ["pyth", "cmc"]);
  assert.deepEqual([...forVault("all").lessLiquid], [mint]);
  assert.equal(forVault(0).lessLiquid.size, 0);
  assert.deepEqual(holdingPrices([], local, 0).mints, []);
});

test("a partially priced aggregate has no direct reference and a fallback cannot enter the total", () => {
  const local = structuredClone(balances);
  const reserve = local.find(b => b.holder === "vault" && b.vaultIndex === 1)!;
  delete reserve.valueUsd;
  delete reserve.price;
  const h = holdings(local, "all");
  const input = holdingPrices(h.rows, local, "all");
  assert.equal(input.prices[reserve.asset.mint], undefined);
  assert.equal(input.observed[reserve.asset.mint]?.length, 1);
  assert.equal(h.unpriced, 1);
  assert.equal(h.total, "967.4");
});

test("a pinned mint with incorrect precision is excluded, an unlisted token is compared only by mint", () => {
  const unknown = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const b = balances.find(b => b.holder === "vault" && b.asset.symbol === "USDC")!;
  const local = [{ ...b, asset: { ...b.asset, decimals: 8 } }, { ...b, asset: { ...b.asset, mint: unknown } }];
  const view = holdingPrices(holdings(local, 0).rows, local, 0);
  assert.deepEqual(view.assets, [{ mint: unknown, decimals: 6 }]);
  assert.equal(view.excluded, 1);
  assert.equal(view.observed[b.asset.mint], undefined);
});

test("vault 0 holds USDC above SOL, sorted by value, shares from the list total", () => {
  const h = holdings(balances, 0);
  assert.deepEqual(h.rows.map((r) => r.symbol), ["USDC", "SOL"]);
  assert.equal(h.rows[1]?.amountText, "7.0000\u00a0SOL");
  assert.equal(h.rows[0]?.amountText, "12,230.00\u00a0USDC");
  assert.equal(h.rows[0]?.name, "USD Coin");
  assert.equal(h.total, "13197.4");
  assert.equal(h.totalText, "$13,197.40");
  assert.equal(h.rows[0]?.shareText, "92.7%");
  assert.equal(h.rows[1]?.shareText, "7.3%");
});

test("a tiny price keeps its significant digits", () => {
  const extra = structuredClone(balances);
  const price = structuredClone(balances[0]!.price!);
  price.value = "0.00001234";
  extra.push({ holder: "vault", vaultIndex: 0, owner: vaults[0]!.address, asset: { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK", decimals: 5 }, amount: "100000000000", price, valueUsd: "12.34" });
  assert.equal(holdings(extra, 0).rows.find((r) => r.key === "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")?.priceText, "$0.000012");
});

test("flat margin follows its own vault and hides conflicted, duplicated or expired evidence", () => {
  const trader = { ...balances.find(b => b.holder === "jupiter")!, holder: "phoenix" as const, amount: "50000000", valueUsd: "50" };
  const at = trader.price!.observedAt;
  const row = venueRows([], [], data.snapshot, 0, at, at, [trader]);
  assert.equal(row.rows[0]?.idle, true);
  assert.equal(row.rows[0]?.pnl, undefined);
  assert.equal(row.total, "50");
  assert.equal(venueRows([], [], data.snapshot, 1, at, at, [trader]).rows.length, 0);
  const negative = { ...trader, amount: "0", valueUsd: "-0.000001" };
  assert.equal(venueRows([], [], data.snapshot, "all", at, at, [negative]).totalText, "−$0.000001");
  const open = { ...data.positions[0]!, owner: trader.owner, venue: "phoenix" as const };
  for (const view of [
    venueRows([trader], [], data.snapshot, 0, at, at, [trader]),
    venueRows([], [open], data.snapshot, 0, at, at, [trader]),
    venueRows([], [], data.snapshot, 0, at + 60_001, at, [trader]),
    venueRows([], [], data.snapshot, 0, at, at + 1, [trader]),
  ]) {
    assert.equal(view.total, undefined);
    assert.equal(view.rows[0]?.idle, undefined);
  }
});

test("missing net equity, an unfilled order or partial venue coverage is not a zero-fee estimate", () => {
  assert.equal(venueRows([], data.positions, data.snapshot, 0).total, undefined);
  const p = data.positions[0]!;
  assert.equal(venueRows([], [p], data.snapshot, 0).total, undefined);
  const held = balances.find(b => b.holder === "jupiter")!;
  assert.equal(venueRows([held, { ...held, valueUsd: undefined }], [{ ...p, equityUsd: "200" }], data.snapshot, 0).total, undefined);
  assert.equal(venueRows([], [data.positions[1]!], data.snapshot, 0).rows[0]!.pnl, undefined);
});

test("a shared trader's net equity and signed funding are counted once, excluding future close fees", () => {
  const a = { ...data.positions[0]!, venue: "phoenix" as const, accruedFeesUsd: "-1", closeFeeUsd: "4" };
  const b = { ...a, symbol: "BTC", unrealizedPnlUsd: "-5", accruedFeesUsd: "3" };
  assert.equal(venueRows([], [a, b], data.snapshot, 0).total, "258.05");
  assert.equal(venueRows([], [{ ...a, equityUsd: "250" }, b], data.snapshot, 0).total, undefined);
  assert.equal(venueRows([], [{ ...data.positions[0]!, equityUsd: "-0.01" }], data.snapshot, 0).total, "-0.01");
});

test("stale and future venue rows keep their labels without reporting a current value", () => {
  const held = balances.find(b => b.holder === "jupiter")!;
  const at = held.price!.observedAt;
  const covered = [{ ...data.positions[0]!, equityUsd: "250" }];
  for (const now of [at - 1, at + 60_001]) {
    assert.equal(venueRows([held], covered, data.snapshot, 0, now, at).total, undefined);
    assert.equal(venueRows([], covered, data.snapshot, 0, now, at).total, undefined);
  }
  assert.equal(venueRows([], covered, data.snapshot, 0, at, at).total, "250");
});

test("the first expiry and any invalid time remain visible across vaults", () => {
  const now = 1_000_000;
  const sol = balances.find((b) => b.asset.mint === "SOL" && b.vaultIndex === 0)!;
  const keyed = { ...sol, price: { ...sol.price!, source: "cmc" as const, observedAt: now - 120_001, sourceAt: now } };
  const fast = { ...sol, price: { ...sol.price!, source: "pyth" as const, observedAt: now, sourceAt: now - 60_000 } };
  const future = { ...sol, price: { ...sol.price!, observedAt: now + 1, sourceAt: now } };
  const zero = { ...sol, price: { ...sol.price!, value: "0" } };
  assert.equal(holdings([fast, keyed], "all", now).rows[0]?.reading, keyed.price);
  assert.equal(holdings([keyed, future], "all", now).rows[0]?.reading, future.price);
  assert.equal(holdings([fast, zero], "all", now).totalText, "—");
});

test("an explicit source must be a canonical byte, with no duplicate or invalid addresses", () => {
  for (const raw of ["", " 0", "-1", "0.0", "01", "1e0", "256"]) assert.equal(resolveSelection(raw, vaults), null);
  assert.equal(resolveSelection("255", [{ ...vaults[0]!, index: 255 }]), 255);
  assert.ok(validVaults(vaults));
  assert.ok(!validVaults([...vaults, vaults[0]!]));
  assert.ok(!validVaults([{ ...vaults[0]!, address: "abc" }]));
  assert.ok(matchingBalances(balances, vaults));
  const usdc = balances.find((b) => b.asset.symbol === "USDC" && b.vaultIndex === 0)!;
  assert.ok(!matchingBalances([{ ...usdc, vaultIndex: 1 }], vaults));
  assert.ok(!matchingBalances([usdc, { ...usdc, asset: { ...usdc.asset, decimals: 9 } }], vaults));
  for (const amount of ["-1", "1.0", "1e9", "18446744073709551616"]) assert.ok(!matchingBalances([{ ...usdc, amount }], vaults));
});

test("Swap links admit only the derived source and network and preserve native SOL", () => {
  const vault = vaults[0]!;
  const token = balances.find(b => b.holder === "vault" && b.vaultIndex === 0 && b.asset.symbol === "USDC")!;
  const make = (program: string, address = associatedTokenAddress(vault.address, token.asset.mint, program)) => ({
    ...token, amount: "4000000", tokenAccount: { program, address, associated: true, state: "initialized" as const, slot: 100 },
  });
  const source = make(TOKEN_PROGRAM);
  const separate = { ...source, amount: "8000000", tokenAccount: { ...source.tokenAccount, associated: false, address: vaults[1]!.address } };
  const [group] = accountGroups([separate, source]);
  assert.ok(!swapProblem(group!, vault, "mainnet-beta"));
  assert.ok(swapProblem(group!, vault, "devnet"));
  assert.ok(swapProblem(group!, vaults[1]!, "mainnet-beta"));
  assert.ok(swapProblem(accountGroups([separate])[0]!, vault, "mainnet-beta"));
  assert.ok(swapProblem(accountGroups([source, source])[0]!, vault, "mainnet-beta"));
  assert.ok(swapProblem(accountGroups([make(TOKEN_PROGRAM, vault.address)])[0]!, vault, "mainnet-beta"));
  assert.ok(swapProblem(accountGroups([make(TOKEN_2022_PROGRAM)])[0]!, vault, "mainnet-beta"));
  assert.ok(swapProblem(accountGroups([{ ...source, asset: { ...token.asset, decimals: 5 } }])[0]!, vault, "mainnet-beta"));
  const sol = balances.find(b => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint === "SOL")!;
  assert.ok(!swapProblem(accountGroups([sol])[0]!, vault, "mainnet-beta"));
});

test("SOL rounds half-even, dust stays visible, and exact source amounts remain available", () => {
  const sol = balances.find((b) => b.asset.mint === "SOL")!;
  for (const [amount, expected, raw] of [
    ["1", "<0.0001", "0.000000001"], ["1000050000", "1.0000", "1.00005"], ["1000150000", "1.0002", "1.00015"],
    ["515750001", "0.5158", "0.515750001"], ["515850000", "0.5158", "0.51585"], ["515749999", "0.5157", "0.515749999"],
  ] as const) {
    const row = holdings([{ ...sol, amount }], 0).rows[0]!;
    assert.equal(row.amountText, expected + "\u00a0SOL");
    assert.equal(row.amount, raw);
    assert.deepEqual(row.sources, [{ index: 0, amount: raw, accounts: 1 }]);
  }
  assert.equal(holdings([{ ...sol, amount: "0" }], 0).rows.length, 0);
});

test("symbol spoofing, wrong mint precision and wrapped SOL cannot impersonate native SOL", () => {
  const sol = balances.find((b) => b.asset.mint === "SOL")!;
  const row = (mint: string, decimals: number) => holdings([{ ...sol, asset: { mint, decimals, symbol: "SOL" } }], 0).rows[0]!;
  assert.equal(row("So11111111111111111111111111111111111111112", 9).symbol, "wSOL");
  assert.equal(row("So11111111111111111111111111111111111111112", 6).unknown, true);
  assert.equal(row(vaults[1]!.address, 9).unknown, true);
});

test("all vaults keeps one exact quantity per source, including multiple accounts", () => {
  const usdc = balances.find((b) => b.asset.symbol === "USDC" && b.vaultIndex === 0)!;
  const row = holdings([...balances, { ...usdc, amount: "1" }], "all").rows[0]!;
  assert.deepEqual(row.sources, [{ index: 0, amount: "12230.000001", accounts: 2 }, { index: 1, amount: "3000", accounts: 1 }]);
});

test("one missing contributor withholds an aggregate valuation and an old quote cannot be hidden", () => {
  const usdc = balances.find((b) => b.asset.symbol === "USDC" && b.vaultIndex === 0)!;
  const absent = { ...usdc };
  delete absent.price;
  const missing = holdings([usdc, absent], "all");
  assert.equal(missing.unpriced, 1);
  assert.equal(missing.totalText, "—");
  assert.equal(missing.rows[0]?.valueUsd, undefined);
  const partial = holdings([...balances, absent], "all");
  assert.equal(partial.unpriced, 1);
  assert.ok(partial.rows.every((r) => r.share === undefined));
  const old = { ...usdc, price: { ...usdc.price!, stale: true } };
  assert.equal(holdings([usdc, old], "all").rows[0]?.reading?.stale, true);
});

test("tiny prices and values do not masquerade as zero", () => {
  const sol = balances.find((b) => b.asset.mint === "SOL")!;
  const h = holdings([{ ...sol, price: { ...sol.price!, value: "0.000000001" }, valueUsd: "0.000000007" }], 0);
  assert.equal(h.rows[0]?.priceText, "<$0.000001");
  assert.equal(h.rows[0]?.valueText, "<$0.01");
  assert.equal(h.totalText, "<$0.01");
});

test("vault labels distinguish case and spacing collisions and the aggregate view", () => {
  const named = vaultOptions({ vaults: [
    { index: 2, address: "a", name: "  all  vaults  " },
    { index: 4, address: "b", name: "reserve" },
    { index: 3, address: "c", name: "Reserve" },
  ] });
  assert.deepEqual(named.map((v) => v.label), ["#2 · all  vaults", "#3 · Reserve", "#4 · reserve"]);
});
