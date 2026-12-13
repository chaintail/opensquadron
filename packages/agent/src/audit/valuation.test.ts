import assert from "node:assert/strict";
import { test } from "node:test";
import { ProposalViewSchema, type DecodedAction, type PerpPosition, type ValuedBalance } from "@opensquadron/contracts";
import proposals from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import * as F from "../tools/fixtures/treasury.ts";
import { computeTreasuryShare, runAuditIntelligence } from "./checks.ts";

const actions: DecodedAction[] = [{ kind: "transfer", asset: F.SOL, from: F.VAULT0, to: F.AGENT, amount: "1" }];
const snapshot = F.snapshot();
const price = { source: "pyth" as const, stale: false, observedAt: F.NOW, value: "10" };
const balance: ValuedBalance = { ...F.holding(F.SOL, "10000000000"), price, valueUsd: "200" };
const position: PerpPosition = {
  ...F.short("100"), collateralUsd: "25", unrealizedPnlUsd: "3", accruedFeesUsd: "3", equityUsd: "25", closeFeeUsd: "0.75",
};
const treasury = { balances: [balance], positions: [position], observedAt: F.NOW - 60_000 };

test("payment share reprices raw amounts and counts net venue equity once", () => {
  const share = computeTreasuryShare(actions, [balance], snapshot, F.NOW, treasury);
  assert.equal(share?.value, "8");
  assert.equal(share?.observedAt, treasury.observedAt);
  assert.equal(computeTreasuryShare(actions, [balance], snapshot, F.NOW)?.value, "10");
});

test("payment share uses settled idle equity and debt only with current, unambiguous evidence", () => {
  const idle = { venue: "phoenix" as const, owner: F.VAULT0, account: F.AGENT, slot: snapshot.slot,
    observedAt: F.NOW - 500, amount: "50000000", valueUsd: "50" };
  const share = (rows = [idle], maxAgeMs = 60_000) => computeTreasuryShare(actions, [balance], snapshot, F.NOW,
    { positions: [], observedAt: F.NOW, idleEquity: rows }, maxAgeMs);
  assert.equal(share()?.value, "6.6667");
  assert.equal(share()?.observedAt, idle.observedAt);
  assert.equal(share([{ ...idle, amount: "0", valueUsd: "-20" }])?.value, "12.5");
  assert.equal(share([idle, idle]), undefined);
  assert.equal(share([{ ...idle, slot: snapshot.slot - 1 }]), undefined);
  assert.equal(share([idle], 499), undefined);
  assert.equal(share([])?.value, "10");
});

test("unknown fees, inconsistent equity, incomplete account reads and unrelated stale prices cannot understate payment share", () => {
  const { accruedFeesUsd: _fees, equityUsd: _equity, ...unknown } = position;
  for (const read of [
    { ...treasury, positions: [unknown] },
    { ...treasury, positions: [{ ...position, equityUsd: "28" }] },
    { ...treasury, positions: [{ ...position, owner: F.AGENT }] },
    { ...treasury, observedAt: F.NOW + 1 },
    { ...treasury, observedAt: F.NOW - 60_001 },
    { ...treasury, balances: [balance, { ...F.holding(F.USDC_REF, "1000000"), price: { ...price, stale: true } }] },
  ]) assert.equal(computeTreasuryShare(actions, read.balances, snapshot, F.NOW, read), undefined);
});

test("a mark that expires while intelligence runs changes the payment from pass to review", async () => {
  const proposal = { ...ProposalViewSchema.parse(proposals[1]), multisig: F.MULTISIG, actions };
  for (const elapsed of [0, 1]) {
    const findings = await runAuditIntelligence({
      proposal, snapshot, treasury, now: F.NOW, clock: () => F.NOW + elapsed, maxAgeMs: 60_000, treasuryShareThresholdPct: "9",
    });
    assert.equal(findings.find(f => f.check === "treasury.share")?.verdict, elapsed === 0 ? "pass" : "review");
  }
});
