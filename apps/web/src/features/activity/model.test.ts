import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import {
  activityRows, applyFilters, contactsOf, labelsKey, LabelConflict, legacyLabels, LEGACY_LABELS_KEY, movedBy, priceAt, PRICE_WINDOW_MS, readLabels, reclaimable, reclaimState,
  resolveVault, writeLabel,
} from "./model.ts";
import type { PriceBook, RowInputs } from "./model.ts";

const data = createFixtureData();
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const prices: PriceBook = { SOL: data.history.SOL?.["1Y"], [USDC]: data.history[USDC]?.["1Y"] };
const inputs: RowInputs = { snapshot: data.snapshot, contacts: contactsOf([], data.snapshot.members), prices, settlements: {}, labels: {} };
const proposal = (index: string): ProposalView => data.proposals.find((p) => p.index === index)!;

test("money moved: the amount sent, sold or put up as collateral; a notional is not money moved", () => {
  assert.equal(movedBy(proposal("4").actions[1])?.amount, "250");
  assert.equal(movedBy({ kind: "swap", sell: { mint: "SOL", symbol: "SOL", decimals: 9 }, buy: { mint: USDC, symbol: "USDC", decimals: 6 }, sellAmount: "2", minBuyAmount: "270", route: "Jupiter" })?.amount, "2");
  assert.equal(movedBy({ kind: "perp.close", venue: "jupiter", market: "SOL-PERP", side: "short", sizeUsd: "100", limitPrice: "140", settle: "sync", account: "x" }), null);
  assert.equal(movedBy(undefined), null);
});

test("the price at the time is the nearest recorded point inside the window, earlier on a tie", () => {
  const t = 1_800_000_000_000;
  const points = [{ t: t - 3 * PRICE_WINDOW_MS, price: "1" }, { t: t - 1000, price: "2" }, { t: t + 1000, price: "3" }];
  assert.equal(priceAt(points, t)?.price, "2");
  assert.equal(priceAt(points, t + 2000)?.price, "3");
  assert.equal(priceAt(points, t + 10 * PRICE_WINDOW_MS), null);
  assert.equal(priceAt([], t), null);
  const tie = [{ t: t + 500, price: "9" }, { t: t - 500, price: "8" }];
  assert.equal(priceAt(tie, t)?.price, "8");
});

test("rent reclaim follows the close rules of the squads package", () => {
  const snapshot = { rentCollector: data.snapshot.rentCollector, staleTransactionIndex: data.snapshot.staleTransactionIndex };
  assert.deepEqual(reclaimable(data.proposals, snapshot).map((p) => p.index), ["4", "3", "2", "1"]);
  const state = (p: Partial<ProposalView>, s = snapshot) => reclaimState({ ...proposal("6"), ...p }, s);
  assert.deepEqual(state({ status: "approved", stale: true }), { state: "blocked", reason: "approved" });
  assert.deepEqual(state({ status: "approved", stale: true, kind: "config" }), { state: "closable" });
  assert.deepEqual(state({ status: "active", index: "9" }), { state: "blocked", reason: "open" });
  assert.deepEqual(state({ status: "active", index: "9", stale: true }), { state: "closable" });
  assert.deepEqual(state({ status: "draft", index: "1" }), { state: "closable" });
  assert.deepEqual(state({ kind: "batch", status: "executed" }), { state: "blocked", reason: "batch" });
  assert.deepEqual(state({ status: "executed" }, { ...snapshot, rentCollector: null }), { state: "blocked", reason: "noCollector" });
});

test("activity orders by execution time, including out-of-order votes and large same-time indices", () => {
  const one = proposal("1");
  const four = proposal("4");
  const ordered = activityRows([
    { ...four, index: "9007199254740993", statusAt: one.statusAt },
    { ...one, statusAt: four.statusAt },
    { ...four, index: "9007199254740992", statusAt: one.statusAt },
  ], inputs);
  assert.deepEqual(ordered.map((r) => r.index), ["1", "9007199254740993", "9007199254740992"]);
});

test("search covers exact indices, addresses, transaction signatures and labels within filters", () => {
  const [hedge, settings] = activityRows(data.proposals, inputs);
  const rows = [{ ...hedge!, label: "Payroll reserve", counterpartyAddress: "ABCDEfGh", fillSignature: "wXtTX" }, settings!];
  const run = (search: string) => applyFilters(rows, { kind: "all", vault: "all", search }).map((r) => r.index);
  for (const term of ["payROLL", "Operations", " #4 ", "4", "USDC", "Jupiter", "ABCDEfGh", "wXtTX", USDC]) {
    assert.deepEqual(run(term), ["4"], term);
  }
  assert.deepEqual(run("ABCDEFGH"), []);
  assert.deepEqual(run("wxttx"), []);
  assert.deepEqual(run(" "), ["4", "1"]);
  assert.deepEqual(applyFilters(rows, { kind: "settings", vault: "all", search: "payroll" }), []);
});

test("labels isolate accounts, watch mode, squadron and network and never silently copy shared notes", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const alice = { mode: "wallet", key: "alice" } as const;
  const key = labelsKey("mainnet", alice, "A");
  store.set(LEGACY_LABELS_KEY, JSON.stringify({ A: { "4": "Old" } }));
  assert.deepEqual(readLabels(key, storage), {});
  assert.deepEqual(legacyLabels("A", storage), { "4": "Old" });
  assert.deepEqual(legacyLabels("B", storage), {});
  writeLabel(key, "4", "Mine", storage, "");
  for (const other of [
    labelsKey("devnet", alice, "A"), labelsKey("mainnet", alice, "B"),
    labelsKey("mainnet", { mode: "watch", key: "alice" }, "A"),
    labelsKey("mainnet", { mode: "wallet", key: "bob" }, "A"),
    labelsKey("mainnet", { mode: "none" }, "A"),
  ]) assert.deepEqual(readLabels(other, storage), {});
  writeLabel(key, "5", "Newer", storage, "");
  assert.throws(() => writeLabel(key, "4", "Stale", storage, "Old"), LabelConflict);
  assert.deepEqual(writeLabel(key, "4", "Updated", storage, "Mine"), { "4": "Updated", "5": "Newer" });
  assert.throws(() => writeLabel(key, "__proto__", "x", storage));
  assert.throws(() => writeLabel(key, "4", "x", null));
  assert.throws(() => writeLabel(key, "4", "x", { ...storage, setItem() { throw new Error("full"); } }));
  for (const invalid of ["{", "[]", '{"4":10}', '{"invalid":"key"}']) {
    store.set(key, invalid);
    assert.throws(() => writeLabel(key, "1", "Update", storage));
    assert.equal(store.get(key), invalid);
  }
});

test("payments use the full verified amount and retain every address for search", () => {
  const send = proposal("2");
  const transfer = send.actions.find(a => a.kind === "transfer")!;
  const first = { ...transfer, amount: "0.000000001" };
  const second = { ...transfer, to: data.snapshot.members[1]!.key, amount: "4" };
  const of = (...actions: ProposalView["actions"]) => activityRows([{ ...send, status: "executed", actions }], inputs)[0]!;
  const pair = of(first, second);
  assert.equal(pair.title, "Send to 2 addresses");
  assert.equal(pair.amount, "4.000000001");
  assert.equal(pair.amountText, "4.000000001 SOL");
  assert.equal(pair.counterpartyAddress, undefined);
  assert.equal(pair.counterparty, "2 addresses");
  const has = (search: string) => applyFilters([pair], { search, vault: "all", kind: "send" }).length > 0;
  for (const search of [first.to, second.to, first.from, "4.000000001", "4", "Controller", "0.000000001", "#2"]) assert.ok(has(search), search);
  assert.ok(!has("#4"));
  assert.ok(!has(second.to.toLowerCase()));
  const repeated = of(first, first);
  assert.equal(repeated.repeatedDestination, true);
  assert.equal(repeated.amountText, "0.000000002 SOL");
  const fake = { ...second, asset: { mint: second.to, decimals: 6, symbol: "USDC" } };
  const mixed = of(first, fake);
  assert.equal(mixed.usd, null);
  assert.equal(mixed.amountText, null);
  assert.equal(mixed.counterparty, "2 destinations");
  const token = of(fake);
  assert.match(token.counterparty, /^Token account /);
  assert.doesNotMatch(token.title, /USDC|Controller/);
  assert.doesNotMatch(token.amountText!, /USDC/);
  const bad = of(first, { ...second, from: first.to });
  assert.equal(bad.amount, null);
  assert.equal(bad.priceAt, null);
  assert.equal(bad.payments?.length, 2);
});

test("resolveVault rejects empty, padded, or malformed query values instead of matching vault 0", () => {
  assert.equal(resolveVault(null, data.snapshot), "all");
  assert.equal(resolveVault("all", data.snapshot), "all");
  assert.equal(resolveVault("", data.snapshot), "all");
  assert.equal(resolveVault("   ", data.snapshot), "all");
  assert.equal(resolveVault("00", data.snapshot), "all");
  assert.equal(resolveVault("-0", data.snapshot), "all");
  assert.equal(resolveVault("0", data.snapshot), 0);
});
