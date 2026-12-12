import { test } from "node:test";
import assert from "node:assert/strict";
import { proposalAttention } from "./attention.ts";

const squad = { multisig: "vault", members: [
  { key: "voter", vote: true, execute: false },
  { key: "executor", execute: true, vote: false },
  { key: "both", execute: true, vote: true },
] };
const active = { multisig: "vault", status: "active" as const, stale: false, approved: [], rejected: [] };
const approved = { ...active, status: "approved" as const };
const none = { count: 0, nextUnlock: null };

test("no badge for watch only, non-members or incomplete reads", () => {
  for (const wallet of [null, "outside"]) assert.deepEqual(proposalAttention(squad, [active, approved], wallet, 10), none);
  assert.deepEqual(proposalAttention(squad, undefined, "both", 10), none);
  assert.deepEqual(proposalAttention(undefined, [active], "both", 10), none);
});

test("stale entries, other squads, past votes, and finished proposals never ask for action", () => {
  assert.deepEqual(proposalAttention(squad, [
    { ...active, approved: ["both"] }, { ...active, rejected: ["both"] },
    { ...active, multisig: "elsewhere" }, { ...active, stale: true }, { ...approved, stale: true },
    { ...approved, status: "executed" }, { ...approved, status: "cancelled" },
    { ...approved, status: "rejected" }, { ...active, status: "draft" },
  ], "both", 10), none);
});

test("permissions and the earliest unlock determine the count and next update", () => {
  const queue = [active, approved, { ...approved, executableAt: 40 }, { ...approved, executableAt: 20 }];
  assert.deepEqual(proposalAttention(squad, queue, "voter", 10), { count: 1, nextUnlock: null });
  assert.deepEqual(proposalAttention(squad, queue, "executor", 10), { count: 1, nextUnlock: 20 });
  assert.deepEqual(proposalAttention(squad, queue, "both", 19), { count: 2, nextUnlock: 20 });
  assert.deepEqual(proposalAttention(squad, queue, "both", 20), { count: 3, nextUnlock: 40 });
  assert.deepEqual(proposalAttention(squad, queue, "both", 40), { count: 4, nextUnlock: null });
});
