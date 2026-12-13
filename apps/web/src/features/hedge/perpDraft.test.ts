import test from "node:test";
import assert from "node:assert/strict";
import { draftPath, type DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { ledgerData, LEDGER } from "./ledger.ts";
import { fixtureQuote } from "./engine/fixture.ts";
import { exactOpenQuote, openSuggestion, perpSuggestion } from "./perpDraft.ts";

const data = ledgerData();
const multisig = data.snapshot.multisig;
const jupiter = data.markets.find(m => m.venue === "jupiter")!;
const phoenix = data.markets.find(m => m.venue === "phoenix")!;
const terms: DraftPerpOrderInput = {
  multisig, op: "open", side: "short", symbol: "SOL", notionalUsd: "112.123456",
};
const now = 1796385600000;
const hash = "#" + draftPath(multisig, { tool: "draft_perp_order", args: terms }).split("#")[1] + "&expiresAt=" + (now + 60000);

test("perp links bind the exact fragment, squadron, operation and five-minute expiry", () => {
  assert.deepEqual(perpSuggestion(hash, multisig, "open", now)?.args, terms);
  assert.equal(perpSuggestion(hash, multisig, "open", now + 60000), null);
  assert.equal(perpSuggestion(hash, multisig, "open", now - 240001), null);
  assert.equal(perpSuggestion(hash, data.snapshot.vaults[0]!.address, "open", now), null);
  assert.equal(perpSuggestion(hash, multisig, "close", now), null);
  assert.equal(perpSuggestion(hash + "&vaultIndex=1", multisig, "open", now), null);
});

test("a USD notional never goes through ratio or base lot rounding", () => {
  const prepared = openSuggestion({ ...terms, collateralUsd: "45.123456", maxSlippageBps: 0 }, jupiter, LEDGER.heldSol);
  assert.deepEqual(prepared.request, { side: "short", symbol: "SOL", notionalUsd: terms.notionalUsd,
    collateralUsd: "45.123456", maxSlippageBps: 0 });
  const derived = openSuggestion(terms, jupiter, LEDGER.heldSol);
  assert.equal(derived.request?.collateralUsd, "37.5");
  assert.equal(derived.request?.maxSlippageBps, 50);
});

test("unavailable terms and inexact units never fall back to a normal planner request", () => {
  const cases: Partial<DraftPerpOrderInput>[] = [
    { vaultIndex: 1 }, { op: "close" }, { symbol: "ETH" }, { side: "long" }, { maxSlippageBps: 101 },
    { venue: "phoenix" }, { venue: "percolator" }, { notionalUsd: "259.688001" }, { notionalUsd: "112.1234561" },
    { collateralUsd: "39.1234561" }, { collateralUsd: "30" }, { collateralUsd: "18446744073709.551616" },
    { notionalUsd: "12", collateralUsd: "9" },
  ];
  for (const update of cases) {
    assert.equal(openSuggestion({ ...terms, ...update }, jupiter, LEDGER.heldSol).request, null, JSON.stringify(update));
  }
  assert.equal(openSuggestion(terms, { ...jupiter, active: false }, LEDGER.heldSol).request, null);
});

test("Phoenix rejects fixed deposits and a quote whose lots cannot represent the requested USD", () => {
  const request = { ...terms, venue: "phoenix" as const, notionalUsd: "130" };
  assert.equal(openSuggestion({ ...request, collateralUsd: "50" }, phoenix, LEDGER.heldSol).request, null);
  const planned = openSuggestion(request, phoenix, LEDGER.heldSol).request!;
  const quote = fixtureQuote(planned, phoenix, phoenix.mark.observedAt);
  assert.ok(exactOpenQuote(planned, quote));
  assert.ok(!exactOpenQuote(planned, { ...quote, sizeBase: "0.9999" }));
  assert.ok(!exactOpenQuote(planned, { ...quote, request: { ...planned, maxSlippageBps: 60 } }));
});
