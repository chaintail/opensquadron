import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, PublicKey, SystemProgram } from "@solana/web3.js";
import { decompileStoredMessage } from "@opensquadron/decode";
import { readDraft } from "../mcp/draft.ts";
import { prepareReview, recheckReview, verifyProposal } from "./proposal.ts";
import { checkDrift, ensureFresh } from "./quote.ts";
import { resolveSite, separateSwap, siteQuote } from "./site.ts";
import { instructionHash, SITE_LIFETIME, siteCurrent } from "./siteGuard.ts";
import { CREATOR, SLOT } from "./e2e/fixture.ts";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@opensquadron/swap";
import type { PacketOptions } from "./e2e/siteFixture.ts";
import { holdings, packet } from "./e2e/siteFixture.ts";

test("a site cannot supply a non-preset limit or reuse an assistant option", async () => {
  for (const limit of [0, 45, 150]) {
    const { request, bank } = await packet({ edit: instructions => {
      instructions.find(i => i.programId.toBase58() === JUPITER_AGGREGATOR_PROGRAM_ID)!.data.writeUInt16LE(limit, 24);
    } });
    const given = bank.state.quotes;
    await assert.rejects(resolveSite(bank.rpc, request, holdings), /supported vault swap/);
    assert.equal(bank.state.quotes, given);
  }
  const { request, bank } = await packet();
  const terms = await resolveSite(bank.rpc, request, holdings);
  const quote = await siteQuote(bank.rpc, terms, bank.client);
  const given = bank.state.quotes;
  await assert.rejects(checkDrift({ ...quote, input: { ...quote.input, draftSlippage: 50 } }, bank.client, SLOT),
    /no longer matches/);
  assert.equal(bank.state.quotes, given);
  assert.equal(bank.state.sent, 0);
});

test("an external swap cannot opt into a split source, even when the direct form could spend it", async () => {
  const { request, bank } = await packet();
  const given = bank.state.quotes;
  const split = [{ ...holdings[0]!, raw: "4000000", totalRaw: "12000000" }, holdings[1]!];
  await assert.rejects(resolveSite(bank.rpc, request, split), /supported vault swap/);
  assert.equal(bank.state.quotes, given);
  assert.equal(bank.state.sent, 0);
});

function sample(name: string) {
  return JSON.parse(readFileSync(new URL("../../../../../packages/swap/test/v2/" + name + ".json", import.meta.url), "utf8"));
}

for (const [name, options] of [
  ["legacy direct", { legacy: true }], ["v0 direct", {}], ["v0 shared", { routed: true }],
  ["v0 native input", { reverse: true }],
  ["v0 Byreal", { sample: sample("direct-byreal") }],
  ["v0 Raydium", { sample: sample("routed") }],
  ["v0 reverse Raydium", { reverse: true, sample: sample("routed-reverse") }],
] as const) test(name + " preserves original swap bytes, amounts, minimum and permissions through simulation and final review", async () => {
  const { request, bank, built } = await packet(options);
  const { rpc, client, state, input } = bank;
  const quotes = state.quotes;
  const terms = await resolveSite(rpc, request, holdings);
  assert.equal(terms.separateOnly, false);
  assert.equal(state.quotes, quotes);
  assert.deepEqual(terms.input, input);
  assert.equal(terms.minimum, built.frozenMinOutRaw);
  state.reprice = true;
  const quote = await siteQuote(rpc, terms, client);
  assert.equal(quote.built.quotedOutRaw, built.quotedOutRaw);
  assert.equal(quote.site?.marketOutRaw, (BigInt(built.quotedOutRaw) + 1n).toString());
  const review = await prepareReview(rpc, quote, CREATOR);
  const actual = decompileStoredMessage(review.verified.message, { encoding: "compact", lookupTables: review.vault.tables });
  assert.equal(instructionHash(actual), terms.site.instructionHash);
  const check = await recheckReview(rpc, review, client, h => rpc.checkBlockhashExpiry(h));
  assert.deepEqual(check.bytes, review.verified.checked.bytes);
  assert.throws(() => verifyProposal({ ...quote, site: { ...quote.site!, instructionHash: "0".repeat(64) } },
    review.vault, review.prepared));
  assert.equal(state.sent, 0);
});

test("origin, vault, signature, clock and paired grant are all mandatory", async () => {
  const { request, bank, tx, grant } = await packet();
  tx.signatures[0]![0] = 1;
  const transaction = Buffer.from(tx.serialize()).toString("base64");
  for (const bad of [{ origin: "http://trade.example" }, { origin: "https://trade.example/" }, { vaultIndex: 1 },
    { vaultAddress: CREATOR }, { transaction }, { transaction: request.transaction + " " },
    { receivedAt: Date.now() - SITE_LIFETIME }, { receivedAt: Date.now() + 5000 },
    { isCurrent: () => false }, { isCurrent: () => { throw Error(); } }]) {
    await assert.rejects(resolveSite(bank.rpc, { ...request, ...bad }, holdings));
  }
  const terms = await resolveSite(bank.rpc, request, holdings);
  const quote = await siteQuote(bank.rpc, terms, bank.client);
  assert.equal(siteCurrent(terms.site, request.receivedAt + SITE_LIFETIME), false);
  grant.current = false;
  assert.throws(() => separateSwap(terms));
  assert.throws(() => ensureFresh(quote));
  await assert.rejects(prepareReview(bank.rpc, quote, CREATOR));
});

test("the only fallback carries editable amounts after an explicit handoff and never copies site bytes", async () => {
  const { request, bank } = await packet({ budget: true });
  const terms = await resolveSite(bank.rpc, request, holdings);
  assert.equal(terms.separateOnly, true);
  await assert.rejects(siteQuote(bank.rpc, terms, bank.client));
  const url = new URL(separateSwap(terms), "https://app.example");
  assert.equal(url.pathname, "/s/" + request.multisig + "/swap");
  assert.deepEqual(readDraft(url.hash, request.multisig, Date.now())?.request, { tool: "draft_swap", args: {
    multisig: request.multisig, sellMint: bank.input.sell.mint, buyMint: "SOL", vaultIndex: 0, sellAmount: "2", maxSlippageBps: 50,
  } });
  assert.equal(bank.state.sent, 0);
});

test("unknown transfers, duplicate or misplaced budgets and changed privileges never offer terms", async () => {
  for (const edit of [
    rows =>
      rows.push(SystemProgram.transfer({ fromPubkey: rows[0]!.keys[0]!.pubkey, toPubkey: new PublicKey(CREATOR), lamports: 1 })),
    rows => rows.unshift(...Array(2).fill(ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }))),
    rows => rows.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })),
    rows => { rows[0]!.keys[3]!.isWritable = true; },
  ] satisfies NonNullable<PacketOptions["edit"]>[]) {
    const { bank, request } = await packet({ edit });
    await assert.rejects(resolveSite(bank.rpc, request, holdings));
  }
});

test("invalid or changed lookup evidence, untrusted pool state and decimals fail closed", async () => {
  for (const bad of ["forgedTable", "wrongTick", "wrongToken", "wrongMint", "wrongProgram", "disagree"] as const) {
    const { bank, request } = await packet({ routed: true });
    bank.state[bad] = true;
    await assert.rejects(resolveSite(bank.rpc, request, holdings), bad);
  }
  const { bank, request, tx } = await packet({ routed: true });
  const terms = await resolveSite(bank.rpc, request, holdings);
  const quote = await siteQuote(bank.rpc, terms, bank.client);
  assert.equal(quote.site?.tables.length, 2);
  bank.state.forgedTable = true;
  await assert.rejects(prepareReview(bank.rpc, quote, CREATOR), /lookup table changed/);
  bank.state.forgedTable = false;
  const ref = tx.message.addressTableLookups[0]!;
  ref.readonlyIndexes.push(ref.writableIndexes[0]!);
  await assert.rejects(resolveSite(bank.rpc, { ...request, transaction: Buffer.from(tx.serialize()).toString("base64") }, holdings));
});

test("a quote must match both ways, the same setup and exact route before and after wallet", async () => {
  const { request, bank } = await packet();
  const terms = await resolveSite(bank.rpc, request, holdings);
  const quote = await siteQuote(bank.rpc, terms, bank.client);
  for (const bad of ["drift", "stale", "future", "noDex", "wrongRoute", "tamper", "changedInstruction"] as const) {
    bank.state[bad] = true;
    await assert.rejects(siteQuote(bank.rpc, terms, bank.client), bad);
    await assert.rejects(checkDrift(quote, bank.client, terms.site.slot), bad);
    bank.state[bad] = false;
  }
  const low = await packet({ out: 1000n });
  const stale = await resolveSite(low.bank.rpc, low.request, holdings);
  await assert.rejects(siteQuote(low.bank.rpc, stale, low.bank.client));
});

test("revocation during the paired slot read prevents a later price request", async () => {
  const { bank, request, grant } = await packet();
  const terms = await resolveSite(bank.rpc, request, holdings);
  const count = bank.state.quotes;
  const original = bank.rpc.readVerified.bind(bank.rpc);
  bank.rpc.readVerified = async (...args) => {
    const result = await original(...args);
    grant.current = false;
    return result;
  };
  await assert.rejects(siteQuote(bank.rpc, terms, bank.client));
  assert.equal(bank.state.quotes, count);
});
