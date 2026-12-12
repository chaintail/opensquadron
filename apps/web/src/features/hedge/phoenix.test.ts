/**
 * The planner's Phoenix path offline: the R1 squadron's multisig on the fixture chain, Phoenix's
 * accounts from the package's chain fixtures (the recorded mainnet PerpAssetMap and synthetic
 * Eternal, Ember and SPL accounts). Nothing is signed or sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AccountInfo, DecodedAction, HedgeRequest, PerpQuote, Rpc } from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { vaultPda } from "@opensquadron/txcheck";
import { buildOpen, phoenixTraderAddress, quote as phoenixQuote } from "@opensquadron/venue-phoenix";
import { MULTISIG as REFERENCE_MULTISIG, VAULT as REFERENCE_VAULT, makeChainCtx, makeTraderAccount, recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { ledgerData } from "./ledger.ts";
import { phoenixChain } from "./fixtures/phoenixChain.ts";
import { decodeVaultMessage, matchesQuote, PrepareError, prepareHedgeProposal } from "./engine/build.ts";
import { decompileStoredMessage } from "@opensquadron/decode";
import { decodeWithVenues } from "../../data/live/venueDecode.ts";
import { SIGNING_VENUES } from "../sign/live.ts";

const data = ledgerData();
const snapshot = data.snapshot;
const MULTISIG = snapshot.multisig;
const VAULT = snapshot.vaults[0]!.address;
const chainWith = (trader: AccountInfo | null) => phoenixChain(snapshot, trader);
const creator = snapshot.members[0]!.key;
const NOW = recordingMeta.observedAt;
const request: HedgeRequest = { symbol: "SOL", side: "short", notionalUsd: "6", collateralUsd: "10", maxSlippageBps: 50 };

const funded = () => makeTraderAccount({ address: phoenixTraderAddress(VAULT, 0, 0), authority: VAULT, collateralQuoteLots: 50_000_000n });
const empty = () => makeTraderAccount({ address: phoenixTraderAddress(VAULT, 0, 0), authority: VAULT, collateralQuoteLots: 0n });

async function phoenixQuoteFor(rpc: Rpc): Promise<PerpQuote> {
  return phoenixQuote({ rpc, now: NOW }, request);
}

function carried(prepared: Awaited<ReturnType<typeof prepareHedgeProposal>>): DecodedAction[] {
  const create = prepared.checked.squads.find((s) => s.name === "vault_transaction_create")!;
  assert.equal(create.decoded.name, "vault_transaction_create");
  if (create.decoded.name !== "vault_transaction_create") return [];
  return decodeVaultMessage(create.decoded.args.transactionMessage);
}

test("the R1 multisig's vault 0 is the vault the Phoenix fixtures hold", () => {
  assert.equal(vaultPda(REFERENCE_MULTISIG, 0), REFERENCE_VAULT);
  assert.equal(vaultPda(MULTISIG, 0), VAULT);
});

test("a Phoenix trader holding the collateral gets one order: checked, and decoding to the planned open", async () => {
  const rpc = chainWith(funded());
  const quote = await phoenixQuoteFor(rpc);
  assert.equal(quote.venue, "phoenix");
  const prepared = await prepareHedgeProposal({ rpc, now: NOW, snapshot, quote, creator });
  assert.equal(prepared.step, "open");
  assert.equal(prepared.plan.instructions.length, 1);
  assert.deepEqual(prepared.checked.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create"]);
  const actions = carried(prepared);
  assert.equal(actions.length, 1);
  const a = actions[0];
  if (!matchesQuote(a, quote)) return assert.fail("the carried order does not match the quote");
  assert.deepEqual([a.venue, a.side, a.sizeBase], ["phoenix", "short", quote.sizeBase]);
  assert.match(prepared.description.title, /Phoenix/);
});

test("a Phoenix trader without collateral gets the deposit first, alone in its proposal", async () => {
  const rpc = chainWith(empty());
  const quote = await phoenixQuoteFor(rpc);
  const prepared = await prepareHedgeProposal({ rpc, now: NOW, snapshot, quote, creator });
  assert.equal(prepared.step, "deposit");
  const actions = carried(prepared);
  assert.deepEqual(actions.map((a) => a.kind), ["token.account.create", "perp.collateral", "perp.collateral"]);
  for (const a of actions.slice(1)) {
    assert.equal(a.kind, "perp.collateral");
    if (a.kind !== "perp.collateral") continue;
    assert.equal(a.direction, "deposit");
    assert.equal(a.amount, "10");
    assert.equal(a.account, phoenixTraderAddress(VAULT, 0, 0));
  }
  assert.ok(!actions.some((a) => a.kind === "perp.open"), "the open is the next proposal");
  assert.equal(prepared.action.kind, "perp.collateral");
});

test("deposit and open together need a buffer, which the planner does not use", async () => {
  const rpc = chainWith(empty());
  const quote = await phoenixQuoteFor(rpc);
  const env = (i: bigint) => ({ multisig: MULTISIG, vault: VAULT, vaultIndex: 0, transactionIndex: i.toString(),
    transactionPda: "11111111111111111111111111111111", ephemeralSigners: [], timeLockSec: 60 });
  const combined = await buildOpen({ rpc, now: NOW }, quote, env(3n));
  assert.equal(combined.instructions.length, 4);
  const txs = await createSquadsWriteBuilders(rpc, async () => combined).createProposal({ multisig: MULTISIG, creator, plan: combined, alsoApprove: true });
  assert.ok(txs.length > 1, `combined create fits one transaction (${txs.length})`);
});

test("a vault Phoenix has not registered stops with the reason", async () => {
  const rpc = chainWith(null);
  const quote = await phoenixQuoteFor(rpc);
  await assert.rejects(
    prepareHedgeProposal({ rpc, now: NOW, snapshot, quote, creator }),
    (e: unknown) => e instanceof PrepareError && /trader account does not exist/.test(e.message),
  );
});

test("a Phoenix order matches its quote by base size and limit, at any number of places", async () => {
  const rpc = chainWith(funded());
  const quote = await phoenixQuoteFor(rpc);
  const fields = { kind: "perp.open", venue: "phoenix", market: "SOL", side: "short", sizeBase: quote.sizeBase,
    limitPrice: `${quote.limitPrice}0000`, settle: "sync", account: phoenixTraderAddress(VAULT, 0, 0) };
  const action = (over: Record<string, string> = {}) => ({ ...fields, ...over }) as DecodedAction;
  assert.equal(matchesQuote(action(), quote), true);
  assert.equal(matchesQuote(action(), { ...quote, limitPrice: quote.limitPrice.includes(".") ? quote.limitPrice : `${quote.limitPrice}.0` }), true);
  assert.equal(matchesQuote(action({ sizeBase: "0.2" }), quote), false);
  assert.equal(matchesQuote(action({ side: "long" }), quote), false);
});

test("the approve and execute screens read a stored Phoenix order and deposit without an unknown-program warning", async () => {
  for (const trader of [funded(), empty()]) {
    const rpc = chainWith(trader);
    const prepared = await prepareHedgeProposal({ rpc, now: NOW, snapshot, quote: await phoenixQuoteFor(rpc), creator });
    const create = prepared.checked.squads.find((s) => s.name === "vault_transaction_create")!;
    if (create.decoded.name !== "vault_transaction_create") assert.fail("no vault message");
    const decoders = SIGNING_VENUES.map((v) => v.decode);
    const results = decompileStoredMessage(create.decoded.args.transactionMessage, { encoding: "compact" })
      .map((ix) => decodeWithVenues(ix, decoders, {}));
    assert.deepEqual(results.flatMap((r) => r.flags.map((f) => f.code)), [], prepared.step);
    assert.ok(results.flatMap((r) => r.actions).every((a) => a.kind !== "unknown"), prepared.step);
  }
});
