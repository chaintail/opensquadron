import { test } from "node:test";
import assert from "node:assert/strict";
import { describe } from "@opensquadron/decode";
import { createFixtureData } from "../../data/fixture/index.ts";
import { COLUMNS, PAYMENT_COLUMNS, fileName, paymentRecords, paymentsCsv, toCsv, toJson } from "./export.ts";
import { activityRows, contactsOf, leadAction } from "./model.ts";
import type { PriceBook } from "./model.ts";

const data = createFixtureData();
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const prices: PriceBook = { SOL: data.history.SOL?.["1Y"], [USDC]: data.history[USDC]?.["1Y"] };
const inputs = {
  snapshot: data.snapshot,
  contacts: contactsOf([], data.snapshot.members),
  prices,
  settlements: {},
  labels: {},
};

/** An independent RFC 4180 reader, so the check does not use the code it checks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += c;
  }
  assert.equal(cell, "", "the file ends with a line break");
  assert.deepEqual(row, []);
  return rows;
}

test("the CSV of the fixture squadron matches its executed proposals row for row", () => {
  const executed = data.proposals.filter((p) => p.status === "executed");
  assert.deepEqual(executed.map((p) => p.index), ["1", "4"], "the fixture executed proposals this check is about");
  const [head, ...body] = parseCsv(toCsv(activityRows(data.proposals, inputs)));
  assert.deepEqual(head, [...COLUMNS]);
  assert.equal(body.length, executed.length);
  executed.forEach((p, i) => {
    const row = Object.fromEntries(COLUMNS.map((c, k) => [c, body[i]![k]!]));
    const lead = leadAction(p)!;
    assert.equal(row.proposal, p.index);
    assert.equal(row.executed_at, new Date(p.statusAt).toISOString());
    assert.equal(row.title, describe(lead).title);
    assert.equal(row.vault, p.vaultIndex === undefined ? "" : data.snapshot.vaults.find((v) => v.index === p.vaultIndex)!.name);
  });
  // Proposal 1 is a settings change: no money moved, so no amount, asset or dollars.
  const one = Object.fromEntries(COLUMNS.map((c, k) => [c, body[0]![k]!]));
  assert.equal(one.kind, "settings");
  assert.equal(one.counterparty, "This squadron");
  assert.deepEqual([one.asset, one.amount, one.usd, one.usd_price_at], ["", "", "", ""]);
  // Proposal 4 puts up 250 USDC of collateral on Jupiter Perps; the dollar price is the recorded one.
  const four = Object.fromEntries(COLUMNS.map((c, k) => [c, body[1]![k]!]));
  assert.equal(four.kind, "hedge");
  assert.equal(four.counterparty, "Jupiter Perps");
  assert.equal(four.asset, "USDC");
  assert.equal(four.amount, "250");
  assert.equal(four.usd, "250");
  assert.match(four.usd_price_at!, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test("a row with no price near its time has no dollars, never a guess", () => {
  const rows = activityRows(data.proposals, { ...inputs, prices: {} });
  const four = rows.find((r) => r.index === "4")!;
  assert.equal(four.usd, null);
  assert.equal(four.usdText, null);
  const csv = parseCsv(toCsv(rows));
  assert.equal(csv[2]![COLUMNS.indexOf("usd")], "");
});

test("cells with commas, quotes and line breaks are quoted; a formula stays text", () => {
  const [row] = activityRows(data.proposals, { ...inputs, labels: { "4": '=HYPERLINK("x"),\nsecond "line"' } });
  const csv = toCsv([row!]);
  assert.match(csv, /"'=HYPERLINK\(""x""\),\nsecond ""line"""/);
  const parsed = parseCsv(csv);
  assert.equal(parsed[1]![COLUMNS.indexOf("label")], `'=HYPERLINK("x"),\nsecond "line"`);
});

test("rows read oldest first and the JSON carries the same records", () => {
  const rows = activityRows(data.proposals, inputs);
  assert.deepEqual(rows.map((r) => r.index), ["4", "1"], "the screen lists newest first");
  const json = JSON.parse(toJson(data.snapshot.multisig, rows)) as { multisig: string; columns: string[]; rows: Record<string, string | null>[] };
  assert.equal(json.multisig, data.snapshot.multisig);
  assert.deepEqual(json.columns, [...COLUMNS]);
  assert.deepEqual(json.rows.map((r) => r.proposal), ["1", "4"]);
  assert.equal(json.rows[0]!.amount, null);
  assert.equal(json.rows[1]!.amount, "250");
});

test("file names carry the start and end of the squadron address", () => {
  assert.equal(fileName(data.snapshot.multisig, "csv"), "opensquadron-activity-HSVR-DN7a.csv");
});

test("CSV and JSON use the time of execution before the proposal number", () => {
  const [four, one] = activityRows(data.proposals, inputs);
  const rows = [{ ...four!, at: one!.at }, { ...one!, at: four!.at }];
  assert.equal(toCsv(rows).split("\r\n")[1]!.split(",")[0], "4");
  assert.equal(JSON.parse(toJson(data.snapshot.multisig, rows)).rows[0].proposal, "4");
});

test("spreadsheet protections include token symbols and indented text without changing JSON", () => {
  const [row] = activityRows(data.proposals, inputs);
  for (const risky of ["=test", "  +test", "   @test", "-test", "\u200b＝test", "\ntext", "\ttext"]) {
    const rows = [{ ...row!, asset: risky, label: risky, vaultLabel: risky, title: risky, counterparty: risky }];
    const csv = toCsv(rows);
    assert.equal(csv.split("'" + risky).length - 1, 5);
    assert.equal(JSON.parse(toJson(data.snapshot.multisig, rows)).rows[0].label, risky);
  }
});

test("a payments export preserves exact transfers, duplicate destinations and untrusted text", () => {
  const base = data.proposals.find(p => p.index === "2")!;
  const transfer = base.actions.find(a => a.kind === "transfer")!;
  const second = { ...transfer, asset: { mint: USDC, decimals: 6, symbol: "=FORGED" }, amount: "100.000001" };
  const row = activityRows([{ ...base, status: "executed", actions: [
    { ...transfer, amount: "0.000000001" }, second, second,
  ] }], { ...inputs, labels: { "2": "=PAYMENT()" } })[0]!;
  assert.equal(row.amount, null);
  assert.equal(row.usd, null);
  const payments = paymentRecords([row]);
  assert.deepEqual(payments.map(p => [p.payment, p.asset, p.amount, p.raw_amount, p.account_type]), [
    ["1", "SOL", "0.000000001", "1", "address"],
    ["2", "USDC", "100.000001", "100000001", "token account"],
    ["3", "USDC", "100.000001", "100000001", "token account"],
  ]);
  assert.equal(payments[1]!.from, transfer.from);
  assert.equal(payments[1]!.to, transfer.to);
  assert.equal(payments[1]!.mint, USDC);
  const lines = parseCsv(paymentsCsv([row]));
  assert.deepEqual(lines[0], [...PAYMENT_COLUMNS]);
  assert.equal(lines.length, 4);
  assert.equal(lines[1]![PAYMENT_COLUMNS.indexOf("label")], "'=PAYMENT()");
  const json = JSON.parse(toJson(data.snapshot.multisig, [row]));
  assert.deepEqual(json.payments, payments);
  assert.equal(json.rows.length, 1);
  assert.equal(json.rows[0].amount, null);
  const fractional = { ...row.payments![0]!, amount: "0.0000000001" };
  assert.equal(paymentRecords([{ ...row, payments: [fractional] }])[0]!.raw_amount, null);
});
