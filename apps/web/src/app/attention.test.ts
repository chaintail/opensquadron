import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView } from "@opensquadron/contracts";
import { createFixtureData } from "../data/fixture/index.ts";
import { needsYou } from "../features/proposals/eligibility.ts";
import { proposalAttention } from "./attention.ts";

function data() {
  const { snapshot: squad, proposals } = createFixtureData();
  const approved = proposals.find(p => p.index === "5")!;
  delete approved.executeCheck;
  const active: ProposalView = { ...approved, status: "active", approved: [], rejected: [] };
  const member = squad.members.find(m => m.key === approved.creator)!;
  squad.members = [
    { ...member, key: "voter", vote: true, execute: false },
    { ...member, key: "executor", execute: true, vote: false },
    { ...member, key: "both", execute: true, vote: true },
  ];
  return { squad, active, approved, now: approved.executableAt! };
}
const none = { count: 0, nextUnlock: null };

test("no badge for watch only, non-members or incomplete reads", () => {
  const { squad, active, approved, now } = data();
  for (const wallet of [null, "outside"]) assert.deepEqual(proposalAttention(squad, [active, approved], wallet, now), none);
  assert.deepEqual(proposalAttention(squad, undefined, "both", now), none);
  assert.deepEqual(proposalAttention(undefined, [active], "both", now), none);
});

test("earlier votes, other squads, stale settings and unsupported requests do not count", () => {
  const { squad, active, approved, now } = data();
  assert.deepEqual(proposalAttention(squad, [
    { ...active, approved: ["both"] }, { ...active, rejected: ["both"] },
    { ...active, multisig: "elsewhere" }, { ...active, stale: true },
    { ...approved, stale: true, kind: "config" }, { ...approved, actions: [] },
    { ...approved, read: { ...approved.read, match: false } }, { ...active, kind: "batch" },
    { ...approved, status: "executed" }, { ...approved, status: "cancelled" },
    { ...approved, status: "rejected" }, { ...active, status: "draft" },
  ], "both", now), none);
  assert.equal(proposalAttention(squad, [{ ...approved, stale: true }], "both", now).count, 1);
});

test("absent, mismatched, expired or locked evidence never fabricates an actionable unlock", () => {
  const { squad, approved, now } = data();
  const missing = { ...approved };
  delete missing.executableAt;
  assert.deepEqual(proposalAttention(squad, [
    missing, { ...approved, executableAt: now + 1 }, { ...approved, threshold: squad.threshold + 1 },
    { ...approved, executeCheck: { scope: "execute", verdict: "unconfirmed", reason: "locked", diffs: [] } },
    { ...approved, executableAt: NaN }, { ...approved, executableAt: Infinity },
  ], "executor", now), none);
});

test("the navigation badge matches Needs you across permission changes and exact unlock times", () => {
  const { squad, active, approved, now } = data();
  const later = (ms: number) => ({ ...approved, executableAt: now + ms, statusAt: approved.statusAt + ms });
  const queue = [active, approved, later(40), later(20)];
  for (const key of ["voter", "executor", "both", "outside"]) {
    for (const dt of [-1, 0, 19, 20, 40, 41]) {
      const result = proposalAttention(squad, queue, key, now + dt);
      const inbox = queue.filter(p => needsYou(p, squad, { key, canSign: true }, now + dt));
      assert.equal(result.count, inbox.length);
      const next = [0, 20, 40].find(t => t > dt);
      assert.equal(result.nextUnlock, next !== undefined && (key === "executor" || key === "both") ? now + next : null);
    }
  }
  assert.deepEqual(proposalAttention(squad, queue, "both", now + 20), { count: 3, nextUnlock: now + 40 });
  assert.deepEqual(proposalAttention(squad, queue, "both", now + 40), { count: 4, nextUnlock: null });
});
