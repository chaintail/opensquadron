import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { batchPage, type BatchReview } from "../../data/api/batch.ts";
import { batchProvider, type BatchSteering } from "./tests/batchFixture.ts";
import { KEYS, MULTISIG, PINNED_NOW } from "./tests/support.ts";
import { recordText, sameWindow } from "./recordText.ts";

async function fixture(state: BatchSteering = { size: 7, executed: 3 }, first = 1) {
  const provider = batchProvider(state);
  const signal = new AbortController().signal;
  const p = await provider.read("useProposal", { multisig: MULTISIG, index: "5" }, { signal });
  const page = await batchPage(provider, p, first, signal);
  const text = () => recordText(p, page, "mainnet-beta", PINNED_NOW).text;
  return { p, page, text };
}

test("a checked window identifies exactly what remains unreviewed and what the counter establishes", async () => {
  const { p, page, text } = await fixture();
  const report = text();
  for (const line of [
    "Checked items 1–5 of 7 only", "Instructions outside this check · 6–7", "3 of 7 executed · 4 unexecuted",
    "Item 4 is next in order", "cannot establish how much anyone received", "Item 3 · Executed", "Item 4 · Next in order",
    "Item 5 · Not executed", "No decoded actions", "Raw instructions unavailable", "Unknown instruction", "c0ffee",
    "UNKNOWN_PROGRAM", "12.345678 USDC (12345678 raw, 6 decimals)", "1.000000001 SOL (1000000001 lamports)",
    "Token accounts", "/s/" + MULTISIG + "/proposals/5", p.pdas.proposal, p.pdas.transaction,
    ...page.items.map(item => item.address), ...page.read.accounts.map(a => a.dataHash),
  ]) assert.ok(report.includes(line), line);
  assert.doesNotMatch(report, /FORGED|https?:|one\.invalid|two\.invalid|Item 6 ·|Item 7 ·/);
});

for (const status of ["approved", "cancelled", "executed", "rejected", "draft", "active"] as const) {
  test("a governance change preserves the actual " + status + " outcome", async () => {
    const executed = status === "executed" ? 7 : status === "approved" || status === "cancelled" ? 3 : 0;
    const { text } = await fixture({ size: 7, executed, status, stale: true }, 6);
    const report = text();
    assert.match(report, /Checked items 6–7 of 7 only.*\nInstructions outside this check · 1–5/);
    assert.match(report, /governance changed since proposal/);
    assert.doesNotMatch(report, /threshold|Item 5 ·/);
    if (status === "approved") assert.match(report, /Item 4 is next in order/);
    else assert.doesNotMatch(report, /next in order/);
    if (status === "cancelled") assert.match(report, /Cancellation stopped later items\. Earlier executions still stand/);
    if (status === "executed") assert.match(report, /7 of 7 executed/);
    if (status === "rejected") assert.match(report, /Rejection stopped this batch/);
    if (status === "draft" || status === "active") assert.match(report, /governance change prevents/);
  });
}

test("only typed facts and exact units can enter a private text file", async () => {
  const { p, page, text } = await fixture();
  const note = "<a href=https://private.invalid/credential>secret note</a>";
  p.memo = note;
  p.flags = [{ code: "UNKNOWN_PROGRAM", severity: "warn", enforcement: "advisory", evidence: { local: note } }];
  const item = page.items[0]!;
  const transfer = item.actions[0]!;
  assert.equal(transfer.kind, "transfer");
  transfer.amount = "9007199.254740993";
  transfer.asset.symbol = note;
  const token = { mint: KEYS.controller, decimals: 6, symbol: "FORGED" };
  item.actions.push({ kind: "memo", detail: note }, {
    kind: "swap", route: note, sell: transfer.asset, sellAmount: transfer.amount, buy: token, minBuyAmount: "0.1234",
  }, {
    kind: "perp.open", venue: "phoenix", market: note, side: "long", settle: "sync",
    account: KEYS.director, sizeUsd: "150", collateral: { asset: token, amount: "15" }, limitPrice: "99",
  });
  const report = text();
  assert.doesNotMatch(report, /credential|href|secret note|private\.invalid|FORGED/);
  assert.match(report, /9007199254740993 lamports/);
  assert.match(report, /Minimum output 0.1234 unverified token \(123400 raw/);
  assert.match(report, /Position size 150 USD/);
  assert.match(report, /Collateral 15 unverified token/);
  transfer.amount = "1.0000000001";
  assert.throws(text);
});

test("a later paired observation may advance slots only", async () => {
  const { page } = await fixture();
  const changed = (edit: (next: BatchReview) => void) => {
    const copy = structuredClone(page);
    edit(copy);
    assert.equal(sameWindow(page, copy), false);
  };
  const passed = structuredClone(page);
  passed.read.accounts.forEach(a => a.slot++);
  assert.equal(sameWindow(page, passed), true);
  changed(p => { p.first++; });
  changed(p => { p.size++; });
  changed(p => { p.executed++; });
  changed(p => { p.vaultIndex++; });
  changed(p => { p.items[0]!.ordinal++; });
  changed(p => { p.items[0]!.innerMessageB64 = "AQ=="; });
  changed(p => { p.items[0]!.actions = []; });
  changed(p => { p.read.match = false; });
  changed(p => { p.read.endpoints.reverse(); });
  changed(p => { p.read.accounts[0]!.slot--; });
  changed(p => { p.read.accounts[3]!.dataHash = "f".repeat(64); });
  page.read.accounts.push({ address: KEYS.controller, slot: 135, dataHash: "a".repeat(64) });
  changed(p => { p.read.accounts.at(-1)!.dataHash = "b".repeat(64); });
});

test("a raw lookup requires the table receipt and names the exact entry and privilege", async () => {
  const { page, text } = await fixture();
  const first = page.items[0]!;
  const bytes = Buffer.from(first.innerMessageB64, "base64");
  const instruction = 4 + 32 * bytes[3]! + 1;
  // Swap the destination reference to the first writable loaded key, from table entry 9.
  bytes[instruction + 3] = bytes[3]!;
  first.innerMessageB64 = Buffer.concat([
    bytes.subarray(0, -1), Buffer.of(1), new PublicKey(KEYS.controller).toBuffer(), Buffer.of(1, 9, 0),
  ]).toString("base64");
  assert.throws(text);
  page.read.accounts.push({ address: KEYS.controller, slot: 136, dataHash: "c".repeat(64) });
  assert.ok(text().includes("lookup " + KEYS.controller + " entry 9 · writable"));
  assert.ok(text().includes("Lookup table · " + KEYS.controller + " · slot 136 · " + "c".repeat(64)));
});

test("incomplete coverage, mismatched parent receipts and swapped proposal indexes fail closed", async () => {
  const { p, page, text } = await fixture();
  p.index = "6";
  assert.throws(text);
  p.index = "5";
  page.read.endpoints.reverse();
  assert.throws(text);
  page.read.endpoints.reverse();
  page.read.accounts[1]!.dataHash = "f".repeat(64);
  assert.throws(text);
  page.read.accounts[1]!.dataHash = p.read.accounts[1]!.dataHash;
  page.items.pop();
  assert.throws(text);
});
