import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecodedAction, ProposalView } from "@opensquadron/contracts";
import { ProposalViewSchema } from "@opensquadron/contracts";
import { transactionPda } from "@opensquadron/squads";
import { buildDeposit, buildOpen, phoenixTraderAddress, quote } from "@opensquadron/venue-phoenix";
import { makeChainCtx, makeTraderAccount, MULTISIG, VAULT } from "@opensquadron/venue-phoenix/testing";
import { compileVaultMessage, decodeVaultMessage } from "../hedge/engine/build.ts";
import { btc, group, payment, proposal, rows, sol, unknown } from "./fixture/composite.ts";
import { activityRows, applyFilters, isKeeper, mintsOf, rowOf, type RowInputs } from "./model.ts";
import { COLUMNS, paymentRecords, recordsOf, toCsv, toJson } from "./export.ts";
import { rangeCsv, rangeReport } from "./range.ts";

const input: RowInputs = {
  snapshot: group, contacts: [{ address: payment.to, label: "PRIVATE_CONTACT" }], labels: { "599": "\t=PRIVATE_NOTE" },
  prices: { [sol.collateral.asset.mint]: [{ t: rows[1]!.statusAt, price: "1" }] },
  settlements: { "599": { state: "filled", fillSig: "5".repeat(88) } },
};
const entry = (...actions: DecodedAction[]) => rowOf(proposal("599", actions), input);

test("two position instructions retain order and independent exact amounts without a proposal fill or price", () => {
  rows.forEach(p => ProposalViewSchema.parse(p));
  for (const orders of [[sol, btc], [btc, sol]]) {
    const row = entry(...orders);
    assert.equal(row.title, "2 position orders");
    assert.equal(row.kind, "hedge");
    for (const key of ["amount", "amountText", "asset", "mint", "usd", "priceAt", "fillSignature"] as const) assert.equal(row[key], null);
    assert.equal(isKeeper(proposal("599", orders)), false);
    assert.deepEqual(mintsOf([proposal("599", orders)]), []);
    const terms = row.actionDetails!;
    assert.equal(terms.length, 2);
    orders.forEach((order, i) => {
      const line = terms[i]!;
      assert.ok(line.kind === "perp.open");
      assert.equal(line.position, String(i + 1));
      assert.equal(line.market, order.market);
      assert.equal(line.notional_usd, order.sizeUsd);
      assert.equal(line.side, "short");
      assert.equal(line.account, order.account);
      assert.equal(line.collateral?.amount, order.collateral.amount);
      assert.equal(line.collateral?.mint, order.collateral.asset.mint);
      assert.equal(line.collateral?.asset, "USDC");
      assert.equal(line.collateral?.raw_amount, order === btc ? "7000001" : "5000000");
    });
    const find = (search: string) => applyFilters([row], { kind: "hedge", vault: 0, search }).length;
    for (const needle of ["SOL", "btc", "Jupiter", "14.97", "17.123456", "7.000001", "5", btc.account, sol.collateral.asset.mint]) assert.equal(find(needle), 1);
    for (const needle of ["7", "#5", "FORGED_SYMBOL", "PRIVATE_MEMO", btc.account.toLowerCase()]) assert.equal(find(needle), 0);
    const record = recordsOf([row])[0]!;
    assert.equal(record.counterparty, null);
    assert.deepEqual(JSON.parse(record.action_details!), terms);
  }
});

test("a mixed execution carries each payment but no subtotal masquerading as a total", () => {
  for (const actions of [[payment, btc], [btc, payment], [payment, unknown, sol]]) {
    const row = entry(...actions);
    assert.equal(row.kind, "other");
    assert.equal(row.amount, null);
    assert.equal(row.counterpartyAddress, undefined);
    assert.equal(row.fillSignature, null);
    for (const kind of ["send", "hedge"] as const) assert.deepEqual(applyFilters([row], { kind, vault: "all" }), [row]);
    assert.equal(paymentRecords([row])[0]!.raw_amount, "9007199254740993");
    assert.doesNotMatch(toJson(group.multisig, [row]), /PRIVATE_|FORGED|deadbeef/);
    assert.deepEqual(row.actionDetails?.map(line => line.kind), actions.map(a => a.kind));
  }
  const opposite = entry(payment, { ...payment, from: payment.to, to: payment.from });
  assert.equal(opposite.amount, null);
  assert.equal(opposite.actionDetails?.length, 2);
  const other = entry(payment, { ...payment, asset: sol.collateral.asset, amount: "0.000001" });
  assert.equal(other.amount, null);
  assert.equal(other.actionDetails?.length, 2);
});

test("a swap input and its minimum output remain distinct from a deposit, withdrawal and close", () => {
  const funding = { kind: "perp.collateral", account: btc.account, venue: "phoenix", direction: "deposit",
    asset: btc.collateral.asset, amount: "0.004" } as const;
  const pair = entry(funding, { ...funding, direction: "withdraw" });
  assert.equal(pair.amount, null);
  const mixed = entry({ kind: "swap", route: "Jupiter", sell: payment.asset, buy: funding.asset, sellAmount: "0.1", minBuyAmount: "7.55" },
    funding, { ...sol, kind: "perp.close", sizeUsd: "0", collateral: undefined, limitPrice: "0" },
    { ...btc, venue: "percolator", sizeBase: "123.000001", counterparty: { account: sol.account, side: "long" } });
  assert.equal(mixed.amount, null);
  assert.equal(mixed.priceAt, null);
  const [swap, deposit, close, counter] = mixed.actionDetails!;
  assert.ok(swap?.kind === "swap" && swap.input.raw_amount === "100000000" && swap.minimum_output.raw_amount === "7550000");
  assert.ok(deposit?.kind === "perp.collateral" && deposit.quantity.amount === "0.004");
  assert.ok(close?.kind === "perp.close" && close.notional_usd === null && close.collateral === null && close.limit_price === null);
  assert.ok(counter?.kind === "perp.open" && counter.size_base === "123.000001" && counter.counterparty?.account === sol.account);
});

test("unknown, setup and configuration payloads never serialize arbitrary text or change a single valid order", () => {
  const setup: DecodedAction[] = ["compute.budget", "memo", "token.account.create"].map(kind =>
    ({ kind, detail: "\t=PRIVATE_TEXT" } as DecodedAction));
  const single = entry(...setup, sol);
  assert.equal(single.amount, "5");
  assert.equal(single.asset, "USDC");
  assert.equal(single.fillSignature, "5".repeat(88));
  assert.equal(single.actionDetails, undefined);
  assert.equal(toCsv([single]).split("\r\n")[0], COLUMNS.join(","));
  const mixed = entry(...setup, unknown, sol, { kind: "config", op: "setTimeLock", before: "PRIVATE_OLD", after: "PRIVATE_NEW" },
    { ...btc, market: "\t=PRIVATE_BAD", collateral: { asset: { ...btc.collateral.asset, decimals: 9 }, amount: "0.000000001" } });
  assert.match(mixed.title, /unrecognized/);
  assert.equal(mixed.amount, null);
  const last = mixed.actionDetails!.at(-1);
  assert.ok(last?.kind === "perp.open" && last.market === null && last.collateral?.asset !== "USDC" && last.collateral?.raw_amount === null);
  for (const text of [toCsv([mixed]), toJson(group.multisig, [mixed])]) assert.doesNotMatch(text, /PRIVATE_|FORGED|deadbeef|private-url/);
  const named = toCsv([mixed], { includeLabels: true });
  assert.match(named, /'\t=PRIVATE_NOTE/);
  assert.doesNotMatch(named, /PRIVATE_(?:MEMO|TEXT|OLD|NEW|BAD)|FORGED|deadbeef/);
  const config = entry({ kind: "config", op: "changeThreshold", before: "2", after: "1" },
    { kind: "config", op: "removeMember", before: "PRIVATE_MEMBER", after: "" });
  assert.equal(config.title, "2 settings changes");
  assert.equal(config.amount, null);
});

test("bounded and complete records use the same ordered terms, including an absent first index and an unexecuted proposal", () => {
  const current = rows[0]!.statusAt + 4_000;
  const range = rangeReport({ highest: "600", from: "596", to: "600", multisig: group.multisig }, rows,
    group, "mainnet-beta", { groupAt: current - 20, startedAt: current - 10, checkedAt: current });
  const full = recordsOf(activityRows(rows, input));
  assert.deepEqual(full.map(r => r.proposal), ["597", "599", "600"]);
  assert.equal(full[2]!.action_details, null);
  assert.equal(range.rows[0]!.account, "absent");
  assert.equal(range.rows[0]!.action_details, null);
  assert.equal(range.rows[2]!.status, "active");
  assert.equal(range.rows[2]!.action_details, null);
  for (const [ri, fi] of [[1, 0], [3, 1]] as const) {
    assert.deepEqual(range.rows[ri]!.action_details, JSON.parse(full[fi]!.action_details!));
    assert.equal(range.rows[ri]!.quantity_basis, null);
    assert.equal(range.rows[ri]!.amount, null);
  }
  assert.match(rangeCsv(range).split("\r\n")[0]!, /,action_details$/);
  assert.doesNotMatch(rangeCsv(range), /PRIVATE_|FORGED|deadbeef|private-url/);
});

test("only a linked Phoenix conversion and deposit can show the same collateral once, with or without an order", async () => {
  const trader = makeTraderAccount({ address: phoenixTraderAddress(VAULT, 0, 0), authority: VAULT, collateralQuoteLots: 1_999_999n });
  const ctx = makeChainCtx({ vault: VAULT, trader });
  const env = { multisig: MULTISIG, vault: VAULT, vaultIndex: 0, transactionIndex: "1", transactionPda: transactionPda(MULTISIG, "1"),
    ephemeralSigners: [], timeLockSec: 0 };
  const deposit = await buildDeposit(ctx, "3.000001", env);
  const pricing = await quote(ctx, { symbol: "SOL", side: "short", notionalUsd: "0.65", collateralUsd: "5", maxSlippageBps: 300 });
  const order = await buildOpen(ctx, pricing, env);
  const snapshot = { ...group, multisig: MULTISIG, vaults: [{ index: 0, address: VAULT }] };
  for (const plan of [deposit, order]) {
    const compact = compileVaultMessage(plan, VAULT);
    const actions = decodeVaultMessage(compact);
    const row = (values: Partial<ProposalView> = {}) => rowOf({
      ...proposal("1", actions), multisig: MULTISIG, innerMessageB64: Buffer.from(compact).toString("base64"), ...values,
    }, { ...input, snapshot });
    const good = row();
    assert.equal(good.amount, "3.000001");
    assert.equal(good.asset, "USDC");
    assert.equal(good.fillSignature, null);
    assert.deepEqual(good.actionDetails!.map(a => a.kind === "perp.collateral" && a.stage).filter(Boolean), ["conversion", "deposit"]);
    assert.equal(row({ innerMessageB64: undefined }).amount, null);
    assert.equal(row({ read: { ...rows[0]!.read, match: false } }).amount, null);
    assert.equal(row({ vaultIndex: 1 }).amount, null);
    assert.equal(row({ actions: [actions[0]!, actions[2]!, actions[1]!, unknown] }).amount, null);
    const changedSetup = structuredClone(plan);
    changedSetup.instructions[0]!.keys[0]!.pubkey = MULTISIG;
    assert.equal(row({ innerMessageB64: Buffer.from(compileVaultMessage(changedSetup, VAULT)).toString("base64") }).amount, null);
    const wrong = structuredClone(actions);
    if (wrong[1]?.kind === "perp.collateral") wrong[1].amount = "6.000002";
    assert.equal(row({ actions: wrong }).amount, null);
  }
});
