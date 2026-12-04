import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateHedgeNotional, divide, multiply } from "@opensquadron/risk";
import { decodeSquadsAccount } from "@opensquadron/squads";
import { usd, leverage, percent, tokenAmount } from "@opensquadron/ui-web";
import { computePlan, liquidationOf, stepLeverage, LIMITS } from "./plan.ts";
import { capText, carryText, feeText, statusWord, venueRows } from "./venues.ts";
import { ledgerData, LEDGER } from "./ledger.ts";
import { createFixtureChain, encodeMultisigAccount, fixtureQuote } from "./engine/fixture.ts";
import { decodeVaultMessage, prepareHedgeProposal, submitHedgeProposal } from "./engine/build.ts";

const data = ledgerData();
const jupiter = data.markets.find((m) => m.venue === "jupiter")!;

function plan(ratioPct: number, movePct = -20, lev: string = LIMITS.leverageCap) {
  return computePlan({
    heldSol: LEDGER.heldSol, price: LEDGER.price, exposure: data.overview.exposure[0]!, navUsd: data.overview.navUsd,
    ratioPct, leverage: lev, market: jupiter, carryModel: "borrow", movePct,
  });
}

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
    ["jupiter", "ready", true, false], ["phoenix", "dataOnly", false, false], ["percolator", "noClosePath", false, true],
  ]);
  assert.equal(statusWord({ ok: true, tradable: true, closePath: false, reasons: [], pins: {} }), "noClosePath");
  assert.equal(feeText(6), "0.06%");
  assert.equal(carryText("-10.4"), "−10.4%");
  assert.equal(carryText("3.1"), "+3.1%");
  assert.equal(capText("50000000"), "$50.00M");
  assert.equal(capText("5000"), "$5,000");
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
  assert.equal(prepared.intent.action, "vault.createAndApprove");
  assert.deepEqual(prepared.checked.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create", "proposal_approve"]);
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
  const sent = await submitHedgeProposal({ rpc: chain, prepared, signTransaction: async (tx) => tx, pollMs: 0 });
  assert.ok(sent.signature.length > 40);
  assert.equal(chain.transactionIndex(), 3n);
});
