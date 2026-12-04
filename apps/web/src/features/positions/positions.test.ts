import { test } from "node:test";
import assert from "node:assert/strict";
import type { PerpPosition, ProposalView } from "@opensquadron/contracts";
import { describe as describeAction } from "@opensquadron/decode";
import { JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { createFixtureData } from "../../data/fixture/index.ts";
import { buildCloseDraft, checkDraftUnchanged, closeEnv, decodePlan } from "./close.ts";
import { createClosePort } from "./fixturePort.ts";
import { buildVenues, carryFor, checkCloseActions, healthTone, liquidationDistance, requestDirection, rowView } from "./model.ts";
import { jupiterPositionAccount, localRpcFor, withVaultAccounts } from "./testdata.ts";

const data = createFixtureData();
const input = (over: Partial<Parameters<typeof buildVenues>[0]> = {}) => ({
  positions: data.positions, markets: data.markets, snapshot: data.snapshot, proposals: data.proposals, closable: () => true, ...over,
});

test("health thresholds: pass from 50%, review from 20%, stop below", () => {
  assert.equal(healthTone("50"), "pass");
  assert.equal(healthTone("49.99"), "review");
  assert.equal(healthTone("20"), "review");
  assert.equal(healthTone("19.9"), "stop");
});

test("carry is signed for the position's side", () => {
  const m = data.markets;
  assert.equal(carryFor({ venue: "jupiter", symbol: "SOL", side: "short" }, m), "-4.2");
  assert.equal(carryFor({ venue: "jupiter", symbol: "SOL", side: "long" }, m), "4.2");
  assert.equal(carryFor({ venue: "phoenix", symbol: "BTC", side: "short" }, m), null);
});

test("liquidation distance is signed percent of the mark", () => {
  assert.equal(liquidationDistance("172.60", "130"), "32.7692");
  assert.equal(liquidationDistance("0", "130"), null);
});

test("venues with positions only, by gross notional; a pending open is not open", () => {
  const venues = buildVenues(input());
  assert.deepEqual(venues.map((v) => v.venue), ["jupiter", "percolator"]);
  const jup = venues[0]!;
  assert.deepEqual(jup.rows.map((r) => r.market), ["SOL-PERP", "BTC-PERP"]);
  const btc = jup.rows[1]!;
  assert.equal(btc.phase, "opening");
  assert.equal(btc.exists, false);
  assert.equal(btc.pnl, null);
  assert.equal(btc.entry, null);
  assert.equal(btc.healthText, null);
  assert.equal(btc.canClose, false);
  // Gross notional counts the filled SOL short only.
  assert.equal(jup.metrics[2]!.value, "$483.70");
  assert.equal(jup.metrics[2]!.caption, "1 position");
  assert.equal(jup.metrics[0]!.value, "$265.05");
  assert.equal(jup.metrics[1]!.value, "+$15.05");
  assert.equal(jup.metrics[3]!.value, "1.82x");
  const sol = jup.rows[0]!;
  assert.equal(sol.healthText, "81%");
  assert.equal(sol.healthTone, "pass");
  assert.equal(sol.ownerLabel, "Vault 0");
  assert.equal(sol.carry, "−4.2% yearly");
  assert.equal(sol.canClose, true);
  assert.equal(venues[1]!.experimental, true);
});

test("a pending request after an executed close reads as closing and keeps its values", () => {
  const p = { ...data.positions[0]!, pending: { state: "pending" as const, request: data.positions[1]!.pending!.state === "pending" ? (data.positions[1]!.pending as { request: string }).request : "", expiresAt: 1 } };
  const close: ProposalView = { ...data.proposals[0]!, index: "99", status: "executed", actions: [{ kind: "perp.close", venue: "jupiter", market: "SOL", side: "short", limitPrice: "139", settle: "keeper", account: p.account }] };
  assert.equal(requestDirection(p.account, [close]), "perp.close");
  const row = rowView(p, input({ proposals: [close] }));
  assert.equal(row.phase, "closing");
  assert.equal(row.exists, true);
  assert.equal(row.canClose, false);
  assert.notEqual(row.pnl, null);
});

test("close decodes to exactly one perp.close on the position", async () => {
  const snapshot = data.snapshot;
  const p: PerpPosition = withVaultAccounts(data.positions[0]!);
  const draft = await createClosePort({ pair: { ok: false } }).build(p, snapshot);
  assert.equal(draft.actions.length, 1);
  assert.equal(draft.close.kind, "perp.close");
  assert.equal(draft.close.account, p.account);
  assert.equal(draft.close.side, "short");
  assert.equal(draft.close.market, "SOL");
  assert.equal(draft.env.vaultIndex, 0);
  assert.equal(draft.env.transactionIndex, (BigInt(snapshot.transactionIndex) + 1n).toString());
  // The builder's own account of its plan agrees with the independent decode.
  assert.deepEqual(draft.plan.actions, draft.actions);
  const words = describeAction(draft.close);
  assert.match(words.title, /^Close a short SOL position/);
  checkDraftUnchanged(draft.plan, draft, { programId: JUPITER_PROGRAM_ID, decode });
});

test("a position whose account is not its owner's position address does not build", async () => {
  await assert.rejects(createClosePort({ pair: { ok: false } }).build(data.positions[0]!, data.snapshot), /PDA|mismatch/i);
});

test("a plan that decodes to anything but one perp.close stops the close", async () => {
  const p = withVaultAccounts(data.positions[0]!);
  const ctx = { rpc: localRpcFor(p), now: 0 };
  const env = closeEnv(data.snapshot, p);
  const plan = await buildClose(ctx, p, "1", 100, env);
  const ix = plan.instructions[0]!;
  const twice = decodePlan({ instructions: [ix, ix] }, { programId: JUPITER_PROGRAM_ID, decode });
  assert.throws(() => checkCloseActions(twice, p), /decodes to perp.close, perp.close/);
  const broken = { ...ix, dataB64: ix.dataB64.slice(0, -4) + "AAA=" };
  assert.throws(() => checkCloseActions(decodePlan({ instructions: [broken] }, { programId: JUPITER_PROGRAM_ID, decode }), p), /unknown/);
  const other = { ...p, account: jupiterPositionAccount(p.owner, "SOL", "long") };
  assert.throws(() => checkCloseActions(decodePlan(plan, { programId: JUPITER_PROGRAM_ID, decode }), other), /another position/);
  await assert.rejects(buildCloseDraft({ position: { ...p, venue: "percolator" }, snapshot: data.snapshot, ctx, venue: { id: "jupiter", programId: JUPITER_PROGRAM_ID, buildClose, decode } }), /No close builder/);
});
