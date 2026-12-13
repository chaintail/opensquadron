import { test } from "node:test";
import { settings } from "./fixtures/network.ts";
import assert from "node:assert/strict";
import { calculateHedgeNotional, divide, multiply } from "@opensquadron/risk";
import { decodeSquadsAccount } from "@opensquadron/squads";
import { usd, leverage, percent, tokenAmount } from "@opensquadron/ui-web";
import { computePlan, liquidationOf, shownPlan, stepLeverage, LIMITS } from "./plan.ts";
import type { PlanInput } from "./plan.ts";
import { capText, carryText, feeText, registrationRow, statusText, statusWord, venueRows, VENUE_ORDER } from "./venues.ts";
import { createVenueRegistry } from "@opensquadron/venues";
import { PERCOLATOR_MARKETS_CLOSED } from "@opensquadron/venue-percolator";
import { ledgerData, LEDGER } from "./ledger.ts";
import { createFixtureChain, encodeMultisigAccount, fixtureQuote } from "./engine/fixture.ts";
import { decodeVaultMessage, HedgeSubmitError, PrepareError, prepareHedgeProposal, submitHedgeProposal, watchHedgeProposal } from "./engine/build.ts";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import type { PerpQuote, Rpc } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";

const data = ledgerData();
const payer = Keypair.generate();
data.snapshot.members[0]!.key = payer.publicKey.toBase58();
const sign = async (tx: VersionedTransaction) => {
  tx.sign([payer]);
  return tx;
};
const fixedTime = () => 1796385600000;
const jupiter = data.markets.find((m) => m.venue === "jupiter")!;

function plan(ratioPct: number, movePct = -20, lev: string = LIMITS.leverageCap) {
  return computePlan({
    heldSol: LEDGER.heldSol, price: LEDGER.price, exposure: data.overview.exposure[0]!, navUsd: data.overview.navUsd,
    ratioPct, leverage: lev, market: jupiter, carryModel: "borrow", movePct,
  });
}

test("a mark with 8 places gives a notional in the venue's 6-place USD unit", () => {
  const fine = { ...jupiter, mark: { ...jupiter.mark, value: "136.12345678" } };
  const p = computePlan({
    heldSol: "1.52", price: "136.12345678", exposure: null, navUsd: "500",
    ratioPct: 50, leverage: "3", market: fine, carryModel: "borrow", movePct: -20,
  });
  assert.equal(p.sizeSol, "0.76");
  assert.equal(p.notionalUsd, divide(multiply("0.76", "136.12345678"), "1", { places: 6, rounding: "halfEven" }));
  assert.equal(p.notionalUsd, "103.453827");
  assert.equal(p.request?.notionalUsd, p.notionalUsd);
  for (const figure of [p.request!.notionalUsd, p.request!.collateralUsd]) {
    assert.ok((figure.split(".")[1] ?? "").length <= 6, figure);
  }
});

test("ratio 50% sizes the ledger's short from risk's notional", () => {
  const p = plan(50);
  const theoretical = calculateHedgeNotional(multiply(LEDGER.heldSol, LEDGER.price), "50");
  assert.equal(p.theoreticalUsd, theoretical);
  const size = divide(theoretical, LEDGER.price, { places: 2, rounding: "halfEven" });
  assert.equal(p.sizeSol, size);
  assert.equal(usd(p.notionalUsd, "halfEven"), "$130.00");
  assert.equal(tokenAmount(p.sizeSol, "SOL", 9, "halfEven"), "1.0000 SOL");
  assert.equal(p.request?.notionalUsd, p.notionalUsd);
  assert.equal(p.collateralUsd, "43.5");
  assert.equal(leverage(p.leverage!, "halfEven"), "2.99x");
  assert.equal(usd(p.carryYearUsd!.value, "halfEven"), "−$13.52");
  assert.equal(p.afterSol, "0.9976");
  assert.equal(p.nowSol, "1.9976");
  const at = (m: number) => p.scenarios.find((c) => c.move === m)!;
  assert.equal(usd(at(-50).hedgedUsd, "halfEven"), "−$64.84");
  assert.equal(usd(at(-50).unhedgedUsd, "halfEven"), "−$129.84");
  assert.equal(usd(p.atMove.hedgedUsd, "halfEven"), "−$25.94");
  assert.equal(usd(p.atMove.unhedgedUsd, "halfEven"), "−$51.94");
  assert.equal(p.scenarios.length, 11);
});

test("an inactive market (stale price) gives a plan with no request instead of throwing", () => {
  const p = computePlan({
    heldSol: LEDGER.heldSol, price: LEDGER.price, exposure: data.overview.exposure[0]!, navUsd: data.overview.navUsd,
    ratioPct: 50, leverage: LIMITS.leverageCap, market: { ...jupiter, active: false }, carryModel: "borrow", movePct: -20,
  });
  assert.equal(p.request, null);
  assert.equal(p.sizeSol, plan(50).sizeSol);
});

test("Phoenix: once its quote is in, every result figure follows the quote's floored size; Jupiter's do not", () => {
  const phoenix = data.markets.find((m) => m.venue === "phoenix")!;
  const input = (market = phoenix, carryModel: PlanInput["carryModel"] = "funding"): PlanInput => ({
    heldSol: LEDGER.heldSol, price: LEDGER.price, exposure: data.overview.exposure[0]!, navUsd: data.overview.navUsd,
    ratioPct: 50, leverage: LIMITS.leverageCap, market, carryModel, movePct: -20,
  });
  const planned = computePlan(input());
  assert.equal(planned.sizeSol, "1", "the plan rounds 0.9988 SOL half-even to 1.00");
  const quoteOf = (venue: "phoenix" | "jupiter", sizeBase: string): PerpQuote => ({
    venue, request: planned.request!, sizeBase, expectedPrice: "130", limitPrice: "129.35", feeUsd: "0.05",
    carryAprPct: phoenix.carryAprPct.value, liquidationPrice: "170", warnings: [], observedAt: phoenix.mark.observedAt,
  });
  // Phoenix floors to whole 0.01 SOL lots: 0.99 SOL fills.
  const shown = shownPlan({ venue: "phoenix", input: input(), plan: planned, quote: quoteOf("phoenix", "0.99"), quoteFresh: true })!;
  assert.equal(shown.sizeSol, "0.99");
  assert.equal(usd(shown.notionalUsd, "halfEven"), "$128.70");
  // A plan that sizes 0.99 SOL itself gives every figure the floored order gives.
  const at99 = computePlan({ ...input(), heldSol: "1.98" });
  assert.equal(at99.sizeSol, "0.99");
  assert.equal(shown.notionalUsd, at99.notionalUsd);
  assert.equal(shown.carryYearUsd?.value, at99.carryYearUsd?.value);
  assert.equal(shown.afterSol, "1.0076", "remaining exposure is held minus the floored short");
  assert.notEqual(shown.afterSol, planned.afterSol);
  assert.notDeepEqual(shown.scenarios, planned.scenarios);
  const at = (p: typeof shown, m: number) => p.scenarios.find((c) => c.move === m)!;
  assert.equal(usd(at(shown, -50).hedgedUsd, "halfEven"), "−$65.49");
  assert.equal(at(shown, -50).unhedgedUsd, at(planned, -50).unhedgedUsd);
  assert.equal(usd(shown.atMove.hedgedUsd, "halfEven"), "−$26.20");
  // The order keeps the quoted request and collateral; leverage is the order's.
  assert.equal(shown.request, planned.request);
  assert.equal(shown.collateralUsd, planned.collateralUsd);
  assert.equal(shown.leverage, divide(shown.notionalUsd, shown.collateralUsd, { places: 2, rounding: "halfEven" }));

  // While the quote loads, and for a quote of another plan, the plan's own figures.
  assert.equal(shownPlan({ venue: "phoenix", input: input(), plan: planned, quote: quoteOf("phoenix", "0.99"), quoteFresh: false }), planned);
  assert.equal(shownPlan({ venue: "phoenix", input: input(), plan: planned, quote: undefined, quoteFresh: false }), planned);
  // Jupiter's figures never change, whatever its quote says.
  const jup = computePlan(input(jupiter, "borrow"));
  assert.equal(shownPlan({ venue: "jupiter", input: input(jupiter, "borrow"), plan: jup, quote: quoteOf("jupiter", "0.99"), quoteFresh: true }), jup);
});

test("ratio 0% proposes nothing", () => {
  const p = plan(0);
  assert.equal(p.request, null);
  assert.equal(p.collateralUsd, "0");
  assert.equal(p.afterSol, p.nowSol);
});

test("leverage steps by 0.5x inside the cap", () => {
  assert.equal(stepLeverage("3", 1, jupiter), "3");
  assert.equal(stepLeverage("3", -1, jupiter), "2.5");
  assert.equal(stepLeverage("0.5", -1, jupiter), "0.5");
  assert.equal(plan(50, 0, "2").collateralUsd, "65");
});

test("venue rows follow the registry flags", () => {
  const rows = venueRows(data.markets, data.venueStatus);
  assert.deepEqual(rows.map((r) => [r.venue, r.word, r.choosable, r.experimental]), [
    ["jupiter", "ready", true, false], ["phoenix", "dataOnly", false, false], ["percolator", "marketsClosed", false, true],
  ]);
  assert.equal(statusWord({ ok: true, tradable: true, closePath: false, reasons: [], pins: {} }), "noClosePath");
  assert.equal(feeText(6), "0.06%");
  assert.equal(carryText("-10.4"), "−10.4%");
  assert.equal(carryText("3.1"), "+3.1%");
  assert.equal(capText("50000000"), "$50.00M");
  assert.equal(capText("5000"), "$5,000");
});

test("venue status words blame the app, not the venue, for a close the app does not build", async () => {
  // A venue the app registers no adapter for: the registry answers "not registered".
  const registry = createVenueRegistry({ venues: [], readGateFile: async () => null });
  const unregistered = await registry.status({} as never, "phoenix");
  assert.equal(statusWord(unregistered), "notInApp");
  assert.deepEqual(statusText("notInApp", "phoenix"), { text: "Not in the app yet", why: "The web app does not build trades here yet" });
  // Percolator on mainnet: its Round 4 markets are resolved, and its own status says so.
  const percolator = data.venueStatus.percolator!;
  assert.deepEqual(percolator.reasons, [PERCOLATOR_MARKETS_CLOSED]);
  assert.equal(statusWord(percolator), "marketsClosed");
  assert.equal(statusWord({ ok: false, tradable: false, closePath: false, reasons: [PERCOLATOR_MARKETS_CLOSED], pins: {} }), "marketsClosed");
  assert.deepEqual(statusText("marketsClosed", "percolator"), { text: "Markets closed", why: "Percolator settled its Round 4 markets. The app does not read Round 5 yet." });
  // Live markets with the market maker refusing: no close path, and no claim of a close the app could reach.
  assert.equal(statusWord({ ok: true, tradable: false, closePath: false, reasons: ["AMM has no verified round-trip close path"], pins: {} }), "noClosePath");
  assert.deepEqual(statusText("noClosePath", "percolator"), { text: "No close path", why: "Its market maker refuses the close. A direct close needs a second trader to sign it, which the web app cannot arrange." });
  assert.deepEqual(statusText("noClosePath", "jupiter"), { text: "No close path", why: "The app cannot build a close here right now" });
  for (const venue of VENUE_ORDER) for (const word of ["ready", "needsSetup", "dataOnly", "noClosePath", "notInApp", "marketsClosed"] as const) {
    assert.doesNotMatch(statusText(word, venue).why ?? "", /venue refuses|direct close works|demo|mock|sample|placeholder/i);
  }
  // Jupiter and Phoenix rows do not change.
  const rows = venueRows(data.markets, data.venueStatus);
  assert.deepEqual(rows.filter((r) => r.venue !== "percolator").map((r) => [r.venue, r.word, statusText(r.word!, r.venue)]), [
    ["jupiter", "ready", { text: "Ready", why: null }],
    ["phoenix", "dataOnly", { text: "Data only", why: "Trading is unavailable for this vault." }],
  ]);
  assert.equal(rows.find((r) => r.venue === "percolator")!.market, null);
});

test("a venue whose read failed says it was not read, never data only", () => {
  // packages/venue-phoenix `status` folds a failed RPC read into its reasons.
  const failed = { ok: false, tradable: false, closePath: false, onboarded: false, pins: {}, reasons: ["RPC endpoints unavailable"] };
  assert.equal(statusWord(failed), "unread");
  assert.equal(statusWord({ ...failed, reasons: ["RPC rate limited"] }), "unread");
  // Phoenix order books change every slot, so two endpoints often answer different bytes: a read to repeat.
  assert.equal(statusWord({ ...failed, reasons: ["Stop: independent RPC endpoints did not match", "Venue health checks failed"] }), "unread");
  assert.equal(statusWord({ ...failed, reasons: ["RPC endpoint rpc.example is behind required context slot 9"] }), "unread");
  assert.deepEqual(statusText("unread", "phoenix"), { text: "Not read", why: "Its status could not be read." });
  const rows = venueRows(data.markets, data.venueStatus, "jupiter", ["phoenix"]);
  assert.deepEqual(rows.map((r) => [r.venue, r.word, r.choosable]), [["jupiter", "ready", true], ["phoenix", "unread", false], ["percolator", "marketsClosed", false]]);
});

test("Phoenix registered: setup, ready and choosable, data only, by its status", () => {
  const pins = data.venueStatus.phoenix!.pins;
  // Registered, vault not onboarded, nothing else wrong: the member can set it up.
  const notOnboarded = { ok: true, tradable: false, closePath: true, onboarded: false, pins,
    reasons: ["Vault Phoenix trader account is not onboarded", "Vault onboarding is required"] };
  assert.equal(statusWord(notOnboarded), "needsSetup");
  assert.deepEqual(statusText("needsSetup", "phoenix"), {
    text: "Needs setup", why: "Vault 0 needs a Phoenix trading account. Your wallet pays rent and fees.",
  });
  // Onboarded and tradable: ready and choosable; Jupiter stays the default choice.
  const ready = { ok: true, tradable: true, closePath: true, onboarded: true, pins, reasons: [] };
  const rows = venueRows(data.markets, { ...data.venueStatus, phoenix: ready });
  assert.deepEqual(rows.map((r) => [r.venue, r.word, r.choosable, r.selected]), [
    ["jupiter", "ready", true, true], ["phoenix", "ready", true, false], ["percolator", "marketsClosed", false, false],
  ]);
  assert.equal(registrationRow(rows[1]!, "ready", false).word, "ready");
  const chosen = venueRows(data.markets, { ...data.venueStatus, phoenix: ready }, "phoenix");
  assert.deepEqual(chosen.map((r) => r.selected), [false, true, false]);
  assert.equal(registrationRow(chosen[1]!, "missing", false).selected, false);
  // An outage must not select a different venue or ask twice for setup.
  const gateMissing = { ...notOnboarded, reasons: [...notOnboarded.reasons, "G-X1b (proof/gates/x1b.json): gate evidence is missing"] };
  assert.equal(statusWord(gateMissing), "dataOnly");
  const off = venueRows(data.markets, { ...data.venueStatus, phoenix: gateMissing }, "phoenix");
  assert.equal(registrationRow(off[1]!, "ready", false).word, "unverified");
  assert.equal(registrationRow(off[1]!, "missing", true).word, "unread");
  assert.equal(registrationRow(off[1]!, undefined, true).word, "unread");
  assert.equal(registrationRow(off[1]!, "restricted", false).word, "unverified");
  assert.equal(registrationRow(off[1]!, "missing", false).word, "unverified");
  assert.deepEqual(off.map((r) => r.selected), [false, false, false]);
  // The server status alone cannot authorize a capabilities update.
  const restricted = { ...notOnboarded, reasons: ["Vault Phoenix trader account lacks required trading capabilities", "Vault onboarding is required"] };
  assert.equal(statusWord(restricted), "dataOnly");
  const denied = venueRows(data.markets, { phoenix: restricted }, "phoenix")[1]!;
  assert.equal(registrationRow(denied, "restricted", false).word, "updateAccess");
  assert.equal(registrationRow(denied, "missing", false).word, "disagreement");
  const missing = venueRows(data.markets, { phoenix: notOnboarded }, "phoenix")[1]!;
  assert.equal(registrationRow(missing, "missing", false).word, "needsSetup");
  assert.equal(registrationRow(missing, "restricted", false).word, "disagreement");
  assert.equal(registrationRow(missing, "ready", false).word, "disagreement");
  assert.equal(registrationRow({ ...missing, market: null }, "missing", false).word, "paused");
  assert.equal(registrationRow({ ...denied, market: { ...denied.market!, active: false } }, "restricted", false).word, "paused");
  assert.equal(registrationRow(chosen[1]!, "ready", true).word, "unread");
  assert.equal(registrationRow(chosen[1]!, "ready", true).selected, false);
  const noSol = venueRows([{ ...missing.market!, symbol: "BTC" }], { phoenix: ready }, "phoenix")[1]!;
  assert.equal(noSol.market, null);
  assert.equal(noSol.choosable, false);
  assert.equal(registrationRow(noSol, "missing", false).word, "paused");
  // Percolator stays out of the planner even when ready.
  const percReady = venueRows(data.markets, { ...data.venueStatus, percolator: ready });
  assert.equal(percReady.find((r) => r.venue === "percolator")!.choosable, false);
});

test("the fixture multisig account decodes to the snapshot", () => {
  const bytes = encodeMultisigAccount(data.snapshot, 2n);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  const m = decodeSquadsAccount({ address: data.snapshot.multisig, owner: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf", lamports: "1", executable: false, dataB64: btoa(s), slot: 1 }, "Multisig");
  assert.equal(m.threshold, 2);
  assert.equal(m.timeLock, 60);
  assert.equal(m.transactionIndex.toString(), "2");
  assert.equal(m.members.length, data.snapshot.members.length);
});

test("the built proposal passes verifyPrepared and decodes to the planned perp.open", async () => {
  const p = plan(50);
  const quote = fixtureQuote(p.request!, jupiter, 1796385600000);
  const { price, distancePct } = liquidationOf(quote, LEDGER.price);
  assert.ok(price.length > 0);
  assert.equal(percent(distancePct, 1, "halfEven", "always").startsWith("+"), true);
  const chain = createFixtureChain(data.snapshot);
  const creator = data.snapshot.members[0]!.key;
  const prepared = await prepareHedgeProposal({ rpc: chain, now: 1796385600000, snapshot: data.snapshot, quote, creator });
  assert.equal(prepared.index, "3");
  assert.equal(prepared.intent.action, "vault.create");
  assert.deepEqual(prepared.checked.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create"]);
  const create = prepared.checked.squads[0]!;
  assert.equal(create.decoded.name, "vault_transaction_create");
  if (create.decoded.name !== "vault_transaction_create") return;
  const actions = decodeVaultMessage(create.decoded.args.transactionMessage);
  assert.equal(actions.length, 1);
  const a = actions[0]!;
  assert.equal(a.kind, "perp.open");
  if (a.kind !== "perp.open") return;
  assert.equal(a.venue, "jupiter");
  assert.equal(a.market, "SOL");
  assert.equal(a.side, "short");
  assert.equal(a.sizeUsd, "130");
  assert.equal(a.collateral?.amount, "43.5");
  const sent = await submitHedgeProposal({ settings, now: fixedTime, rpc: chain, prepared, signTransaction: sign, pollMs: 0 });
  assert.ok(sent.signature.length > 40);
  assert.equal(chain.transactionIndex(), 3n);
});

test("an index that moves during the build is refused with its reason (QA-03a MEDIUM-3a)", async () => {
  const p = plan(50);
  const quote = fixtureQuote(p.request!, jupiter, 1796385600000);
  const chain = createFixtureChain(data.snapshot);
  const steer = globalThis as { __s20FixtureChain?: { raceIndex?: boolean } };
  steer.__s20FixtureChain = { raceIndex: true };
  try {
    await assert.rejects(
      prepareHedgeProposal({ rpc: chain, now: 1796385600000, snapshot: data.snapshot, quote, creator: data.snapshot.members[0]!.key }),
      (e: unknown) => e instanceof PrepareError && e.failure.kind === "refused" && e.failure.refusal.message.length > 0,
    );
  } finally {
    delete steer.__s20FixtureChain;
  }
});

test("a sent hedge waits through blockhash expiry with the client's confirm (QA-03a MEDIUM-3d)", async () => {
  const p = plan(50);
  const quote = fixtureQuote(p.request!, jupiter, 1796385600000);
  const chain = createFixtureChain(data.snapshot);
  const prepared = await prepareHedgeProposal({ rpc: chain, now: 1796385600000, snapshot: data.snapshot, quote, creator: data.snapshot.members[0]!.key });
  const asked: { signature: string; lastValidBlockHeight?: number }[] = [];
  const confirming = Object.assign(Object.create(chain) as typeof chain, {
    confirm: async (signature: string, o?: { lastValidBlockHeight?: number }) => {
      asked.push({ signature, ...o });
      return { signature, slot: 1, confirmationStatus: "confirmed" as const, err: null };
    },
  });
  const sent = await submitHedgeProposal({ settings, now: fixedTime, rpc: confirming, prepared, signTransaction: sign, pollMs: 0 });
  assert.deepEqual(asked, [{ signature: sent.signature, lastValidBlockHeight: prepared.prepared.lastValidBlockHeight }]);
  const failing = Object.assign(createFixtureChain(data.snapshot), {
    confirm: async () => { throw new Error("Transaction blockhash expired"); },
  });
  await assert.rejects(submitHedgeProposal({ settings, now: fixedTime, rpc: failing, prepared, signTransaction: sign, pollMs: 0 }), /expired/);
});

test("FIX-SEND2: hedge proposal goes through the shared broadcaster, watches same signature while undecided, and rebuilds on fresh index after expiry", async () => {
  const p = plan(50);
  const quote = fixtureQuote(p.request!, jupiter, 1796385600000);
  const chain = createFixtureChain(data.snapshot);
  const creatorKey = Keypair.generate();
  const snapshot = {
    ...data.snapshot,
    members: data.snapshot.members.map((m, idx) => (idx === 0 ? { ...m, key: creatorKey.publicKey.toBase58() } : m)),
  };
  const chainWithMember = createFixtureChain(snapshot);
  const creator = creatorKey.publicKey.toBase58();
  const prepared = await prepareHedgeProposal({ rpc: chainWithMember, now: 1796385600000, snapshot, quote, creator });
  assert.equal(prepared.index, "3");

  let clock = 0;
  let landed = false;
  let walletCalls = 0;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];
  const epA: Rpc = {
    ...chainWithMember,
    endpoint: "https://hedge-a.test",
    send: async (txB64) => {
      primarySent.push(txB64);
      if (primarySent.length >= 4) landed = true;
      return "HedgeSigA";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 500, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...chainWithMember,
    endpoint: "https://hedge-b.test",
    send: async (txB64) => {
      secondarySent.push(txB64);
      return "HedgeSigB";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 500, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const broadcast: BroadcastPairClients = {
    endpoints: [epA, epB],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> => ({
      state: "valid",
      blockHeight: 400,
      heights: [400, 400],
      slots: [500, 500],
      endpoints: [epA.endpoint, epB.endpoint],
    }),
  };

  const sent = await submitHedgeProposal({ settings, now: fixedTime,
    rpc: chainWithMember,
    broadcast,
    broadcastOptions: {
      resendIntervalMs: 2_000,
      pollIntervalMs: 2_000,
      expiryPollIntervalMs: 4_000,
      confirmTimeoutMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
    prepared,
    signTransaction: async (tx) => {
      walletCalls += 1;
      tx.sign([creatorKey]);
      return tx;
    },
    pollMs: 2_000,
  });
  assert.ok(sent.signature.length > 40);
  assert.equal(walletCalls, 1);
  assert.equal(primarySent.length, 4);
  assert.equal(secondarySent.length, 4);
  assert.ok([...primarySent, ...secondarySent].every((b) => b === primarySent[0]));

  // Undecided at cap -> watchHedgeProposal watches the same signature (0 sends, 0 wallet calls) until both endpoints confirm expiry;
  // then a fresh prepareHedgeProposal rebuilds cleanly (and advances to the fresh index if index 3 was taken on chain).
  let clock2 = 0;
  let expired = false;
  const sends2: string[] = [];
  const ep2A: Rpc = { ...epA, send: async (txB64) => { sends2.push(txB64); return "HedgeSig2"; }, getSignatureStatuses: async (sigs) => sigs.map(() => null) };
  const ep2B: Rpc = { ...epB, send: async (txB64) => { sends2.push(txB64); return "HedgeSig2"; }, getSignatureStatuses: async (sigs) => sigs.map(() => null) };
  const broadcast2: BroadcastPairClients = {
    endpoints: [ep2A, ep2B],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> =>
      expired
        ? { state: "expired", blockHeight: 2_000_000_000, heights: [2_000_000_000, 2_000_000_001], slots: [2_000_000_100, 2_000_000_101], endpoints: [ep2A.endpoint, ep2B.endpoint] }
        : { state: "valid", blockHeight: 400, heights: [400, 400], slots: [500, 500], endpoints: [ep2A.endpoint, ep2B.endpoint] },
  };
  let caught: unknown;
  try {
    await submitHedgeProposal({ settings, now: fixedTime,
      rpc: chainWithMember,
      broadcast: broadcast2,
      broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
      prepared,
      signTransaction: async (tx) => {
        walletCalls += 1;
        tx.sign([creatorKey]);
        return tx;
      },
      pollMs: 2_000,
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof HedgeSubmitError && caught.kind === "undecided" && caught.pending !== undefined);
  assert.deepEqual(Object.keys(caught.pending).sort(), ["lastValidBlockHeight", "signature"]);
  const sendsBeforeWatch = sends2.length;
  expired = true;
  await assert.rejects(
    watchHedgeProposal({
      settings,
      rpc: chainWithMember,
      broadcast: broadcast2,
      broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
      pending: caught.pending,
    }),
    (e: unknown) => e instanceof HedgeSubmitError && e.kind === "expired",
  );
  assert.equal(sends2.length, sendsBeforeWatch);
  assert.equal(walletCalls, 2);

  // If another proposal took index 3 on chain, rebuilding after expiry builds on fresh index 4.
  await submitHedgeProposal({ settings, now: fixedTime, rpc: chain, prepared: await prepareHedgeProposal({ rpc: chain, now: 1796385600000, snapshot: data.snapshot, quote, creator: data.snapshot.members[0]!.key }), signTransaction: sign, pollMs: 0 });
  const rebuilt = await prepareHedgeProposal({ rpc: chain, now: 1796385600000, snapshot: data.snapshot, quote, creator: data.snapshot.members[0]!.key });
  assert.equal(rebuilt.index, "4");
});
