import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView, Settlement } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import {
  activityRows, applyFilters, contactsOf, dayHeader, groupByDay, labelsKey, LabelConflict, legacyLabels, LEGACY_LABELS_KEY, kindOf, mintsOf, movedBy, priceAt, PRICE_WINDOW_MS, readLabels, reclaimable, reclaimState,
  resolveKind, resolveVault, usdAt, vaultOptions, writeLabel,
} from "./model.ts";
import type { PriceBook, RowInputs } from "./model.ts";

const data = createFixtureData();
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const prices: PriceBook = { SOL: data.history.SOL?.["1Y"], [USDC]: data.history[USDC]?.["1Y"] };
const inputs: RowInputs = { snapshot: data.snapshot, contacts: contactsOf([], data.snapshot.members), prices, settlements: {}, labels: {} };
const proposal = (index: string): ProposalView => data.proposals.find((p) => p.index === index)!;

test("only executed proposals are rows, newest first", () => {
  const rows = activityRows(data.proposals, inputs);
  assert.deepEqual(rows.map((r) => [r.index, r.kind]), [["4", "hedge"], ["1", "settings"]]);
  assert.equal(rows[0]?.title, "Open a short SOL-PERP position on Jupiter");
  assert.equal(rows[0]?.vaultLabel, "Operations");
  assert.equal(rows[0]?.amountText, "250.00\u00a0USDC");
  assert.equal(rows[0]?.usdText, "$250.00");
  assert.equal(rows[1]?.vaultLabel, null);
  assert.equal(rows[1]?.amountText, null);
});

test("a send names its recipient from the address book, then the members, then a short key", () => {
  const send: ProposalView = {
    ...proposal("2"),
    status: "executed",
    actions: [{ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: data.snapshot.vaults[0]!.address, to: data.snapshot.members[1]!.key, amount: "1.5" }],
  };
  const stranger = "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj";
  const row = (to: string, book: { label: string; address: string }[] = []) =>
    activityRows([{ ...send, actions: [{ ...send.actions[0]!, to } as never] }], { ...inputs, contacts: contactsOf(book, data.snapshot.members) })[0]!;
  assert.equal(row(data.snapshot.members[1]!.key).counterparty, "Controller");
  assert.equal(row(stranger).counterparty, "BZ2a…CjBj");
  assert.equal(row(stranger, [{ label: "Landlord", address: stranger }]).counterparty, "Landlord");
  assert.equal(row(data.snapshot.vaults[1]!.address).counterparty, "Reserve");
  assert.equal(row(stranger).amountText, "1.5000\u00a0SOL");
  assert.equal(kindOf(send), "send");
});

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

test("dollars are exact: amount times price, two places, half to even", () => {
  const at = 1_800_000_000_000;
  const moved = { asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: "0.333333333" };
  assert.deepEqual(usdAt(moved, at, { SOL: [{ t: at, price: "138.205" }] }), { usd: "46.07", priceAt: at });
  assert.equal(usdAt(moved, at, {}), null);
  assert.equal(usdAt(null, at, { SOL: [{ t: at, price: "1" }] }), null);
});

test("a keeper fill signature shows only once filled", () => {
  const filled: Settlement = { state: "filled", fillSig: "5".repeat(88) };
  const pending: Settlement = { state: "pending", request: "x", expiresAt: 1 };
  assert.equal(activityRows(data.proposals, { ...inputs, settlements: { "4": filled } })[0]?.fillSignature, "5".repeat(88));
  assert.equal(activityRows(data.proposals, { ...inputs, settlements: { "4": pending } })[0]?.fillSignature, null);
  assert.equal(activityRows(data.proposals, inputs)[0]?.keeper, true);
});

test("filters by kind and by vault; unknown values fall back to all", () => {
  const rows = activityRows(data.proposals, inputs);
  assert.deepEqual(applyFilters(rows, { kind: "hedge", vault: "all" }).map((r) => r.index), ["4"]);
  assert.deepEqual(applyFilters(rows, { kind: "all", vault: 1 }).map((r) => r.index), []);
  assert.deepEqual(applyFilters(rows, { kind: "all", vault: 0 }).map((r) => r.index), ["4"]);
  assert.deepEqual(applyFilters(rows, { kind: "settings", vault: "all" }).map((r) => r.index), ["1"]);
  assert.equal(resolveKind("nonsense"), "all");
  assert.equal(resolveKind("swap"), "swap");
  assert.equal(resolveVault("9", data.snapshot), "all");
  assert.equal(resolveVault("1", data.snapshot), 1);
  assert.deepEqual(vaultOptions(data.snapshot).map((v) => v.label), ["Operations", "Reserve"]);
});

test("days group newest first and name today", () => {
  const now = Date.UTC(2026, 11, 4, 12);
  assert.equal(dayHeader(now - 3600_000, now), "Today");
  assert.equal(dayHeader(Date.UTC(2026, 11, 3, 16), now), "3\u00a0Dec");
  assert.equal(dayHeader(Date.UTC(2025, 11, 3, 16), now), "3\u00a0Dec\u00a02025");
  const groups = groupByDay(activityRows(data.proposals, inputs), Date.UTC(2026, 11, 4, 12));
  assert.equal(groups.length, 2);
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

test("labels are kept per squadron, trimmed, capped, and removed by an empty text", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.deepEqual(readLabels("A", storage), {});
  assert.deepEqual(writeLabel("A", "4", "  Hedge   for\nNovember ", storage), { "4": "Hedge for November" });
  assert.deepEqual(writeLabel("B", "4", "Other", storage), { "4": "Other" });
  assert.deepEqual(readLabels("A", storage), { "4": "Hedge for November" });
  assert.equal(writeLabel("A", "1", "x".repeat(200), storage)["1"]?.length, 80);
  assert.deepEqual(writeLabel("A", "4", "   ", storage), { "1": "x".repeat(80) });
  store.set("A", "not json");
  assert.deepEqual(readLabels("A", storage), {});
  assert.deepEqual(readLabels("A", null), {});
});

test("the price reads the rows need are the distinct mints of what was moved", () => {
  assert.deepEqual(mintsOf(data.proposals.filter((p) => p.status === "executed")), [USDC]);
  assert.deepEqual(mintsOf(data.proposals), ["SOL", USDC].filter((m) => mintsOf(data.proposals).includes(m)));
  assert.deepEqual(mintsOf([]), []);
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
