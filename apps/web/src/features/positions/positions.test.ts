import { test } from "node:test";
import { settings } from "../hedge/fixtures/network.ts";
import assert from "node:assert/strict";
import type { DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { findFullClose, matchesFullClose } from "./draft.ts";
import type { PerpPosition, ProposalView } from "@opensquadron/contracts";
import { describe as describeAction } from "@opensquadron/decode";
import { JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { createFixtureData } from "../../data/fixture/index.ts";
import { buildCloseDraft, checkDraftUnchanged, closeEnv, decodePlan } from "./close.ts";
import { createClosePort } from "./fixturePort.ts";
import { buildVenues, carryFor, checkCloseActions, closePathOpen, healthTone, liquidationDistance, requestDirection, rowView } from "./model.ts";
import { jupiterPositionAccount, localRpcFor, withVaultAccounts } from "./testdata.ts";

const data = createFixtureData();

test("full close suggestions identify one owner, market, side, venue and amount", () => {
  const p = data.positions.find(p => p.venue === "jupiter" && p.symbol === "SOL")!;
  assert.equal(p.symbol, "SOL");
  const args: DraftPerpOrderInput = { multisig: data.snapshot.multisig, op: "close", venue: "jupiter", vaultIndex: 0,
    side: p.side, symbol: p.symbol, notionalUsd: p.notionalUsd, collateralUsd: p.collateralUsd, maxSlippageBps: 100 };
  const row = rowView(p, input({ proposals: [] }));
  assert.equal(findFullClose(args, p.owner, [row]).row?.key, row.key);
  assert.equal(findFullClose(args, p.owner, [row, { ...row, account: p.owner }]).row, null);
  assert.equal(findFullClose(args, p.owner, [{ ...row, markExact: null }]).row, null);
  assert.equal(findFullClose(args, p.owner, [{ ...row, reviewIndex: "5" }]).row, null);
  assert.equal(findFullClose(args, p.owner, [{ ...row, phase: "closing" }]).row, null);
  assert.equal(findFullClose(args, p.owner, [{ ...row, canClose: false }]).row, null);
  assert.equal(findFullClose(args, p.account, [row]).row, null);
  const updates: Partial<DraftPerpOrderInput>[] = [
    { op: "open" }, { venue: "phoenix" }, { vaultIndex: 1 }, { symbol: "BTC" },
    { side: p.side === "long" ? "short" : "long" }, { maxSlippageBps: 101 },
    { notionalUsd: "0.01" }, { collateralUsd: "0.01" },
  ];
  for (const update of updates) assert.ok(!matchesFullClose({ ...args, ...update }, p.owner, p), JSON.stringify(update));
});
const input = (over: Partial<Parameters<typeof buildVenues>[0]> = {}) => ({
  now: data.overview.observedAt, positions: data.positions, markets: data.markets, snapshot: data.snapshot, proposals: data.proposals, closable: () => true, ...over,
});

test("health scores apply cushion thresholds above required maintenance", () => {
  assert.equal(healthTone("150"), "pass");
  assert.equal(healthTone("149.99"), "review");
  assert.equal(healthTone("120"), "review");
  assert.equal(healthTone("119.9"), "stop");
});

test("a working adapter alone never authorizes a Phoenix close without proof and the vault trader", () => {
  const live = { ok: true, closePath: true, tradable: true, onboarded: true, reasons: [], pins: {} };
  assert.equal(closePathOpen(live, "phoenix"), true);
  assert.equal(closePathOpen(undefined, "phoenix"), false);
  for (const key of ["ok", "closePath", "tradable", "onboarded"]) {
    assert.equal(closePathOpen({ ...live, [key]: false }, "phoenix"), false);
  }
  const { onboarded, ...unscoped } = live;
  assert.ok(onboarded);
  assert.equal(closePathOpen(unscoped, "phoenix"), false);
  assert.equal(closePathOpen({ ...unscoped, tradable: false, reasons: ["G-X1b (proof/gates/x1b.json): missing"] }), false);
});

test("each Phoenix owner needs its own check, a fresh position and an active market", () => {
  const p: PerpPosition = { ...data.positions[0]!, venue: "phoenix", symbol: "SOL" };
  const second = { ...p, owner: p.account, account: p.owner };
  const m = { ...data.markets.find(m => m.venue === "phoenix")!, active: true, symbol: "SOL" as const };
  const check = input({
    snapshot: { vaults: [{ address: p.owner, index: 0 }, { address: second.owner, index: 7 }] },
    markets: [m], positions: [p, second], proposals: [],
    closable: (venue, owner) => venue === "phoenix" && owner === second.owner,
  });
  assert.equal(rowView(p, check).canClose, false);
  assert.equal(rowView(second, check).canClose, true);
  assert.equal(rowView(second, { ...check, positionsAt: data.overview.observedAt - 60_001 }).canClose, false);
  assert.equal(rowView(second, { ...check, markets: [] }).canClose, false);
  assert.equal(rowView(second, { ...check, markets: [{ ...m, active: false }] }).canClose, false);
  assert.equal(rowView(second, { ...check, markets: [{ ...m, mark: { ...m.mark, stale: true } }] }).canClose, false);
});

test("carry is signed for the position's side", () => {
  const m = data.markets;
  assert.equal(carryFor({ venue: "jupiter", symbol: "SOL", side: "short" }, m, data.overview.observedAt), "-4.2");
  assert.equal(carryFor({ venue: "jupiter", symbol: "SOL", side: "long" }, m, data.overview.observedAt), "4.2");
  assert.equal(carryFor({ venue: "phoenix", symbol: "BTC", side: "short" }, m, data.overview.observedAt), null);
});

test("carry expires on the earlier clock and never promotes a chain fallback to zero cost", () => {
  const now = data.overview.observedAt;
  const m = data.markets.find(m => m.venue === "phoenix")!;
  const p = { venue: "phoenix", symbol: "SOL", side: "short" } as const;
  for (const patch of [{ stale: true }, { observedAt: now + 1 }, { sourceAt: now - 60_000 }, { observedAt: now - 60_000 }, { sourceAt: now + 1 }]) {
    assert.equal(carryFor(p, [{ ...m, mark: { ...m.mark, ...patch } }], now), null);
    assert.equal(carryFor(p, [{ ...m, carryAprPct: { ...m.carryAprPct, ...patch } }], now), null);
  }
  assert.equal(carryFor(p, [{ ...m, carryAprPct: { ...m.carryAprPct, source: "chain", value: "0" } }], now), null);
  assert.equal(carryFor(p, [m], now), "2.4");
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
  assert.equal(jup.metrics[0]!.value, "—");
  assert.match(jup.valuationNote!, /Net equity is unavailable/);
  assert.equal(jup.metrics[1]!.value, "+$15.05");
  assert.equal(jup.metrics[3]!.value, "—");
  const sol = jup.rows[0]!;
  assert.equal(sol.healthText, "81%");
  assert.equal(sol.healthTone, "stop");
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
  const draft = await createClosePort({ settings }).build(p, snapshot);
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
  await assert.rejects(createClosePort({ settings }).build(data.positions[0]!, data.snapshot), /PDA|mismatch/i);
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

test("shared Phoenix collateral is counted once across markets and identity includes both market and side", () => {
  const a: PerpPosition = { ...data.positions[0]!, venue: "phoenix", collateralUsd: "100", equityUsd: "103",
    unrealizedPnlUsd: "2", accruedFeesUsd: "1", symbol: "SOL", side: "short", liquidationPrice: "0" };
  const b = { ...a, symbol: "BTC", unrealizedPnlUsd: "3" };
  const action = { kind: "perp.close", market: "SOL", side: "short", account: a.account, venue: a.venue } as const;
  const proposal = { ...data.proposals[0]!, index: "120", status: "active", stale: false, actions: [action] } as ProposalView;
  const solMarket = data.markets.find(m => m.venue === "phoenix")!;
  const markets = [solMarket, { ...solMarket, symbol: "BTC" as const }];
  const [view] = buildVenues(input({ positions: [a, b], proposals: [proposal], markets }));
  assert.equal(view?.metrics[0]!.exact, "103");
  assert.equal(view?.metrics[1]!.exact, "5");
  assert.equal(new Set(view!.rows.map(r => r.key)).size, 2);
  assert.equal(view?.rows.find(r => r.position.symbol === "BTC")?.reviewIndex, null);
  const sol = view?.rows.find(r => r.position.symbol === "SOL");
  assert.equal(sol?.reviewIndex, "120");
  assert.equal(sol?.liquidation, null);
  assert.equal(sol?.canClose, false);
  assert.equal(requestDirection(b.account, [{ ...proposal, status: "executed" }], b), null);
});

test("reported net equity or explicit fees retain exact values, without deducting a future close charge", () => {
  for (const terms of [{ accruedFeesUsd: "0.050001" }, { equityUsd: "264.999999" }]) {
    const p = { ...data.positions[0]!, closeFeeUsd: "2", ...terms };
    const [view] = buildVenues(input({ positions: [p] }));
    assert.equal(view!.metrics[0]!.exact, "264.999999");
    assert.equal(view!.metrics[3]!.exact, "1.83");
    if ("equityUsd" in terms) assert.match(view!.valuationNote!, /breakdown/);
  }
});

test("expired position reads, absent prices and contradictory fees do not become current margin or leverage", () => {
  const p = { ...data.positions[0]!, equityUsd: "264", accruedFeesUsd: "1.05" };
  const now = data.overview.observedAt;
  for (const patch of [{ positionsAt: now - 60_001 }, { positionsAt: now + 1 }, { markets: [] }]) {
    const view = buildVenues(input({ positions: [p], ...patch }))[0]!;
    assert.equal(view.metrics[0]!.exact, null);
    assert.equal(view.metrics[1]!.exact, null);
    assert.equal(view.metrics[3]!.exact, null);
    assert.equal(view.rows[0]!.healthText, null);
    assert.equal(view.rows[0]!.mark, null);
    assert.match(view.valuationNote!, /prices/);
  }
  const conflict = buildVenues(input({ positions: [{ ...p, equityUsd: "265" }] }))[0]!;
  assert.equal(conflict.metrics[0]!.exact, null);
  assert.match(conflict.valuationNote!, /fee/);
});

test("a previously approved vault close still blocks a duplicate after a settings change", () => {
  const position = data.positions[0]!;
  const action = { kind: "perp.close", account: position.account, venue: position.venue, market: position.symbol,
    side: position.side, settle: "keeper", limitPrice: "139" } as const;
  const base = { ...data.proposals[0]!, index: "77", kind: "vault", status: "approved", stale: true, actions: [action] } as ProposalView;
  const check = (patch: Partial<ProposalView>) => rowView(position, input({ proposals: [{ ...base, ...patch }] }));
  assert.equal(check({}).reviewIndex, "77");
  assert.equal(check({}).canClose, false);
  assert.equal(check({ kind: "batch" }).reviewIndex, "77");
  assert.equal(check({ kind: "config" }).reviewIndex, null);
  assert.equal(check({ status: "active" }).reviewIndex, null);
  assert.equal(check({ status: "draft" }).reviewIndex, null);
  assert.equal(check({ status: "executed" }).reviewIndex, null);
  assert.equal(check({ status: "active", stale: false }).reviewIndex, "77");
  assert.equal(check({ actions: [{ ...action, market: "other" }] }).reviewIndex, null);
});
