import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView } from "@opensquadron/contracts";
import { proposalPda, transactionPda } from "@opensquadron/squads";
import { moveRange, newestBounds, rangeCsv, rangeFile, rangeFresh, rangeProblem, rangeReport, withRangeLabels } from "./range.ts";
import { describe } from "@opensquadron/decode";
import { createFixtureData } from "../../data/fixture/index.ts";
import { COLUMNS, PAYMENT_COLUMNS, fileName, paymentRecords, paymentsCsv, recordsOf, toCsv, toJson } from "./export.ts";
import { activityRows, contactsOf, leadAction } from "./model.ts";
import type { PriceBook } from "./model.ts";

const data = createFixtureData();
const named = { includeLabels: true };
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
  const [head, ...body] = parseCsv(toCsv(activityRows(data.proposals, inputs), named));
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
  const csv = toCsv([row!], named);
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
    const csv = toCsv(rows, named);
    assert.equal(csv.split("'" + risky).length - 1, 5);
    assert.equal(JSON.parse(toJson(data.snapshot.multisig, rows, named)).rows[0].label, risky);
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
  const payments = paymentRecords([row], named);
  assert.deepEqual(payments.map(p => [p.payment, p.asset, p.amount, p.raw_amount, p.account_type]), [
    ["1", "SOL", "0.000000001", "1", "address"],
    ["2", "USDC", "100.000001", "100000001", "token account"],
    ["3", "USDC", "100.000001", "100000001", "token account"],
  ]);
  assert.equal(payments[1]!.from, transfer.from);
  assert.equal(payments[1]!.to, transfer.to);
  assert.equal(payments[1]!.mint, USDC);
  const lines = parseCsv(paymentsCsv([row], named));
  assert.deepEqual(lines[0], [...PAYMENT_COLUMNS]);
  assert.equal(lines.length, 4);
  assert.equal(lines[1]![PAYMENT_COLUMNS.indexOf("label")], "'=PAYMENT()");
  const json = JSON.parse(toJson(data.snapshot.multisig, [row], named));
  assert.deepEqual(json.payments, payments);
  assert.equal(json.rows.length, 1);
  assert.equal(json.rows[0].amount, null);
  const fractional = { ...row.payments![0]!, amount: "0.0000000001" };
  assert.equal(paymentRecords([{ ...row, payments: [fractional] }])[0]!.raw_amount, null);
});
const highest = "18446744073709551615";
const first = 9_007_199_254_740_993n;
const request = { multisig: data.snapshot.multisig, from: String(first), to: String(first + 4n), highest };
const group = { ...data.snapshot, slot: 100, transactionIndex: highest };
const at = 1_796_385_620_000;
const times = { groupAt: at - 10, startedAt: at - 5, checkedAt: at };

function retained(offset: number, status: ProposalView["status"] = "executed"): ProposalView {
  const base = data.proposals.find(p => p.index === "2")!;
  const transfer = base.actions.find(a => a.kind === "transfer")!;
  const index = String(first + BigInt(offset));
  const { multisig } = group;
  const pdas = { transaction: transactionPda(multisig, index), proposal: proposalPda(multisig, index) };
  return {
    ...base, threshold: group.threshold, status, statusAt: at - (offset + 1) * 1000, index, pdas,
    actions: [{ ...transfer, asset: { mint: "SOL", decimals: 9 }, amount: "9007199.254740993" }],
    read: {
      match: true, endpoints: ["https://one.test/path?key=NEVER_EXPORT", "https://two.test/"],
      accounts: [multisig, pdas.transaction, pdas.proposal].map(address => ({ address, slot: 100, dataHash: "a".repeat(64) })),
    },
  };
}

test("range bounds are inclusive canonical u64 values, support one through 500 numbers and never round", () => {
  assert.deepEqual(newestBounds(highest), { from: "18446744073709551116", to: highest });
  assert.deepEqual(newestBounds("1"), { from: "1", to: "1" });
  assert.deepEqual(newestBounds("499"), { from: "1", to: "499" });
  assert.equal(rangeProblem({ ...request, ...newestBounds(highest) }), null);
  assert.equal(rangeProblem({ ...request, from: highest, to: highest }), null);
  for (const bad of ["", "0", "+1", "-1", "1e1", "001", "1.0", " 10", "1 ", "18446744073709551616"]) {
    for (const field of ["from", "to", "highest"]) assert.ok(rangeProblem({ ...request, [field]: bad }));
  }
  assert.ok(rangeProblem({ ...request, from: "100", to: "99" }));
  assert.ok(rangeProblem({ ...request, to: String(first + 500n) }));
  assert.ok(rangeProblem({ ...request, highest: request.from }));
  assert.deepEqual(moveRange(request, "earlier"), { from: String(first - 5n), to: String(first - 1n) });
  assert.deepEqual(moveRange(request, "later"), { from: String(first + 5n), to: String(first + 9n) });
  const near = { ...request, from: "2", to: "8", highest: "9" };
  assert.deepEqual(moveRange(near, "earlier"), { from: "1", to: "1" });
  assert.deepEqual(moveRange(near, "later"), { from: "9", to: "9" });
  assert.equal(moveRange({ ...near, from: "1" }, "earlier"), null);
  assert.equal(moveRange({ ...near, to: "9" }, "later"), null);
  assert.deepEqual(moveRange({ ...near, from: "mistyped" }, "newest"), { from: "1", to: "9" });
});

test("range CSV and JSON cover each number including gaps, with no dates inferred from order or partial batch totals", () => {
  const label = ' =SUM(1,2) "quoted"\r\n🍑';
  const batch = { ...retained(2, "cancelled"), kind: "batch" as const };
  const plain = rangeReport(request, [retained(4), retained(1, "active"), batch, retained(0)], group, "mainnet-beta", times);
  const report = withRangeLabels(plain, group, { [request.from]: label, [String(first + 1n)]: "NEVER_EXPORT" });
  assert.ok(plain.rows.every(row => row.label === null));
  assert.ok(plain.rows.filter(row => row.vault !== null).every(row => row.vault === "Vault " + row.vault_index));
  assert.throws(() => withRangeLabels(plain, data.snapshot, {}));
  assert.doesNotMatch(rangeCsv(plain) + JSON.stringify(plain), /SUM|Operations|NEVER_EXPORT/);
  const raw = JSON.stringify(report);
  const json = JSON.parse(raw);
  assert.doesNotMatch(raw, /NEVER_EXPORT|two\.test|fill_signature|usd_price_at/);
  assert.equal(json.scope.indexes_checked, 5);
  assert.equal(json.scope.retained_proposals, 4);
  assert.equal(json.scope.executed_proposals, 2);
  assert.equal(json.scope.batch_headers, 1);
  assert.equal(json.scope.absent_accounts, 1);
  assert.equal(json.scope.vaults, "all");
  assert.equal(json.scope.filters, "none");
  assert.equal(json.scope.highest, highest);
  assert.equal(json.rows[0].label, label);
  assert.equal(json.rows[0].amount, "9007199.254740993");
  assert.equal(json.rows[0].transfer_instructions[0].raw_amount, "9007199254740993");
  assert.equal(json.rows[1].executed_at, null);
  assert.equal(json.rows[2].amount, null);
  assert.deepEqual(json.rows[2].transfer_instructions, []);
  assert.equal(json.rows[3].account, "absent");
  assert.equal(json.rows[3].status_at, null);
  assert.ok(json.rows[4].executed_at < json.rows[0].executed_at);
  const csv = rangeCsv(report);
  const [head, ...body] = parseCsv(csv);
  assert.equal(body.length, 5);
  for (const [i, row] of body.entries()) {
    assert.equal(row.length, head!.length);
    const fields = Object.fromEntries(head!.map((k, j) => [k, row[j]!]));
    assert.equal(fields.proposal, String(first + BigInt(i)));
    assert.equal(fields.first_inclusive, request.from);
    assert.equal(fields.last_inclusive, request.to);
    assert.equal(fields.multisig, group.multisig);
    assert.equal(fields.executed_proposals, "2");
    assert.equal(fields.amount, i === 0 || i === 4 ? "9007199.254740993" : "");
    assert.equal(fields.label, i === 0 ? "'" + label : "");
    assert.deepEqual(JSON.parse(fields.transfer_instructions!), json.rows[i].transfer_instructions);
    assert.equal(fields.executed_at, json.rows[i].executed_at ?? "");
  }
  assert.doesNotMatch(csv, /NEVER_EXPORT|two\.test/);
  assert.ok(rangeFile(report, "csv").endsWith(`-${group.multisig}-range-${request.from}-${request.to}.csv`));
});

test("a checked empty range retains exact absence evidence for 500 rows through u64 max", () => {
  const report = rangeReport({ ...request, ...newestBounds(highest) }, [], group, "devnet", times);
  assert.equal(report.scope.absent_accounts, 500);
  assert.equal(report.scope.executed_proposals, 0);
  assert.equal(report.rows[499]?.proposal, highest);
  assert.ok(report.rows.every(r => r.account === "absent" && r.executed_at === null && r.status_at === null && r.amount === null));
  assert.equal(parseCsv(rangeCsv(report)).length, 501);
});

test("a scoped report refuses wrong groups, overlap, omitted evidence, changed providers and impossible times", () => {
  const row = retained(0);
  const report = (rows: ProposalView[]) => rangeReport(request, rows, group, "devnet", times);
  for (const rows of [
    [row, row], [retained(-1)], [retained(5)], [{ ...row, multisig: group.createKey }],
    [{ ...row, read: { ...row.read, match: false } }], [{ ...row, read: { ...row.read, accounts: [] } }],
    [{ ...row, threshold: group.threshold + 1 }],
    [{ ...row, read: { ...row.read, accounts: row.read.accounts.map(a => ({ ...a, slot: 99 })) } }],
    [{ ...row, pdas: retained(1).pdas }], [{ ...row, statusAt: at + 1 }], [{ ...row, statusAt: 0 }],
    [row, { ...retained(1), read: { ...retained(1).read, endpoints: ["https://three.test", "https://two.test"] as [string, string] } }],
  ]) assert.throws(() => report(rows));
  assert.throws(() => rangeReport(request, [row], data.snapshot, "devnet", times));
  assert.equal(rangeFresh(at + 59_990, times), true);
  assert.equal(rangeFresh(at + 59_991, times), false);
  assert.equal(rangeFresh(at, { ...times, checkedAt: at + 1 }), false);
  assert.equal(rangeFresh(at, { ...times, startedAt: at - 60_001 }), false);
  assert.equal(rangeFresh(at, { ...times, groupAt: 0 }), false);
});
test("public copies use decoded payment keys and numeric vaults even for a matching contact, member or vault name", () => {
  const base = data.proposals.find(p => p.index === "2")!;
  const action = base.actions.find(a => a.kind === "transfer")!;
  const owner = data.snapshot.members[0]!;
  const vault = data.snapshot.vaults[0]!;
  const note = '=SUM(4,5) "Sécurité" 💚';
  const snapshot = {
    ...data.snapshot,
    vaults: [{ ...vault, name: "=Vault name" }],
    members: [{ ...owner, label: "Member nickname" }],
  };
  const labelData = { ...inputs, snapshot, labels: { [base.index]: note } };
  for (const [to, contact, expected] of [
    [owner.key, true, "+Book nickname"], [owner.key, false, "Member nickname"], [vault.address, true, "=Vault name"],
  ] as const) {
    const rows = activityRows([{ ...base, status: "executed", vaultIndex: vault.index, actions: [{ ...action, to }] }], {
      ...labelData, contacts: contactsOf(contact ? [{ address: to, label: "+Book nickname" }] : [], snapshot.members),
    });
    const before = structuredClone(rows);
    assert.equal(rows[0]!.counterparty, expected);
    const labels = /nickname|SUM|Vault name|Sécurité/;
    const json = toJson(snapshot.multisig, rows);
    assert.doesNotMatch(json + toCsv(rows) + paymentsCsv(rows), labels);
    const file = JSON.parse(json);
    assert.equal(file.rows[0].counterparty, to);
    assert.equal(file.rows[0].vault, "Vault " + vault.index);
    assert.equal(file.payments[0].to, to);
    assert.equal(file.payments[0].label, null);
    assert.equal(file.rows[0].label, null);
    const included = JSON.parse(toJson(snapshot.multisig, rows, named));
    assert.equal(included.rows[0].counterparty, expected);
    assert.equal(included.rows[0].label, note);
    assert.equal(included.payments[0].label, note);
    assert.equal(included.payments[0].vault, "=Vault name");
    assert.equal(parseCsv(toCsv(rows, named))[1]![COLUMNS.indexOf("counterparty")],
      expected === "Member nickname" ? expected : "'" + expected);
    assert.deepEqual(rows, before);
  }
});

test("multi-asset and repeated payments preserve every line and amount while sharing only unique destination keys", () => {
  const base = data.proposals.find(p => p.index === "2")!;
  const send = base.actions.find(a => a.kind === "transfer")!;
  const to = data.snapshot.members[0]!.key;
  const token = data.snapshot.vaults[0]!.address;
  const rows = activityRows([{ ...base, status: "executed", actions: [
    { ...send, to, amount: "0.000000001" }, { ...send, to, amount: "2" },
    { ...send, to: token, asset: { mint: USDC, decimals: 6, symbol: "alias" }, amount: "11.000001" },
  ] }], { ...inputs, labels: { "2": "personal" }, contacts: [{ label: "alias", address: to }] });
  const output = JSON.parse(toJson(data.snapshot.multisig, rows));
  assert.equal(output.rows[0].counterparty, to + ", " + token);
  assert.equal(output.rows[0].amount, null);
  assert.deepEqual(output.payments.map((l: { raw_amount: string }) => l.raw_amount), ["1", "2000000000", "11000001"]);
  assert.doesNotMatch(JSON.stringify(output) + paymentsCsv(rows), /personal|alias|Operations/);
  assert.equal(parseCsv(toCsv(rows))[1]![COLUMNS.indexOf("counterparty")], to + ", " + token);
  const ambiguous = { ...rows[0]!, counterparty: "private nickname", payments: [{ ...rows[0]!.payments![0]!, to: "not a public key" }] };
  assert.equal(recordsOf([ambiguous])[0]!.counterparty, null);
});
