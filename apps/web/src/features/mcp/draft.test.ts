import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, draftPath } from "@opensquadron/contracts/agentic";
import type { DraftRequest } from "@opensquadron/contracts/agentic";
import { readDraft, reviewPath } from "./draft.ts";

const multisig = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const other = "11111111111111111111111111111111";
const now = 1_800_000_000_000;
const transfer: DraftRequest = { tool: "draft_transfer", args: { multisig, to: other, mint: "SOL", amount: "0.000000001", memo: "Fee refund 🪴" } };
const swap: DraftRequest = { tool: "draft_swap", args: { multisig, sellMint: other, buyMint: "SOL", sellAmount: "12.00", maxSlippageBps: 10, vaultIndex: 0 } };
const perp: DraftRequest = { tool: "draft_perp_order", args: { multisig, symbol: "BTC", op: "close", side: "short", notionalUsd: "1200.01" } };
const hash = (request: DraftRequest, expiresAt = now + 300_000) => "#" + draftPath(multisig, request).split("#")[1] + "&expiresAt=" + expiresAt;

test("all three exact drafts round-trip without a quote or authorization", () => {
  for (const request of [transfer, swap, perp]) {
    assert.deepEqual(readDraft(hash(request), multisig, now), { request, expiresAt: now + 300_000 });
    assert.equal(readDraft(hash(request), other, now), null);
    assert.equal(readDraft(hash(request), multisig, now + 300_000), null);
  }
});

test("reject untimed, expired, long-lived, ambiguous or partially decoded requests", () => {
  const h = hash(transfer);
  for (const bad of [h + "&expiresAt=123", h + "&d=a", h + "\n", h.split("&")[0]!, hash(transfer, now),
    hash(transfer, now + 300_001), h.replace("#d=", "#d=="), "#d=" + "a".repeat(8192) + "&expiresAt=" + (now + 1),
    "#d=" + Buffer.from(canonicalJson({ ...transfer, signature: "ignored" })).toString("base64url") + "&expiresAt=" + (now + 1)]) {
    assert.equal(readDraft(bad, multisig, now), null);
  }
  assert.equal(readDraft(h, multisig, NaN), null);
});

test("reject unusable addresses, misleading memos, equal swap assets and non-positive quantities", () => {
  const bad: DraftRequest[] = [
    { ...transfer, args: { ...transfer.args, amount: "-1" } },
    { ...transfer, args: { ...transfer.args, memo: "test\u202e" } },
    { ...transfer, args: { ...transfer.args, to: "Z".repeat(32) } },
    { ...swap, args: { ...swap.args, buyMint: other } },
    { ...swap, args: { ...swap.args, sellAmount: "0.000" } },
    { ...perp, args: { ...perp.args, collateralUsd: "-4" } },
  ];
  for (const request of bad) assert.equal(readDraft(hash(request), multisig, now), null);
});

test("route each kind once, preserving every requested term and the original deadline", () => {
  const open: DraftRequest = { ...perp, args: { ...perp.args, op: "open" } };
  for (const [request, screen] of [[transfer, "send"], [swap, "swap"], [perp, "positions"], [open, "hedge"]] as const) {
    const arrival = hash(request);
    assert.equal(reviewPath(arrival, multisig, now), "/s/" + multisig + "/" + screen + arrival);
    assert.equal(reviewPath(arrival, multisig, now + 300_000), null);
    assert.equal(reviewPath(arrival, other, now), null);
  }
});
