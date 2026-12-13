import test from "node:test";
import assert from "node:assert/strict";
import { decompileStoredMessage, EndpointMismatchError } from "@opensquadron/decode";
import { decodeSwapDetails, JUPITER_AGGREGATOR_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { encodeVaultMessage } from "@opensquadron/txcheck";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { CREATOR, fixture, SLOT } from "./e2e/fixture.ts";
import { checkDrift, loadQuote, verified } from "./quote.ts";
import { PublicKey } from "@solana/web3.js";
import { verifyEffects } from "./vault.ts";
import { prepareReview, recheckReview, verifyCurrentState, verifyProposal } from "./proposal.ts";

test("ordinary quotes cannot opt into an absent, changed or invalid draft option", async () => {
  const f = fixture();
  for (const slippage of [-1, 0, 1, 40, 45, 45.5, 51, 150, 199, 201, 500, NaN, Infinity]) {
    await assert.rejects(loadQuote(f.rpc, { ...f.input, slippage }, f.client), /does not match/);
  }
  for (const slippage of [-1, 45.5, 201, 500, NaN, Infinity]) {
    await assert.rejects(loadQuote(f.rpc, { ...f.input, slippage, draftSlippage: slippage }, f.client), /does not match/);
  }
  for (const slippage of [44, 50]) {
    await assert.rejects(loadQuote(f.rpc, { ...f.input, slippage, draftSlippage: 45 }, f.client), /does not match/);
  }
  assert.deepEqual([f.state.rpcRequests, f.state.quotes, f.state.sent], [0, 0, 0]);
});

test("the quote provider cannot replace a reviewed draft limit or retry on different terms", async () => {
  const f = fixture();
  const input = { ...f.input, slippage: 45, draftSlippage: 45 };
  const quote = await loadQuote(f.rpc, input, f.client);
  await assert.rejects(checkDrift({ ...quote, input: { ...input, slippage: 50, draftSlippage: undefined } },
    f.client, SLOT), /no longer matches/);
  assert.deepEqual(f.state.requestedLimits, ["45"]);
  for (const replacement of [40, 50]) {
    f.state.replaceLimit = replacement;
    await assert.rejects(loadQuote(f.rpc, input, f.client));
    await assert.rejects(checkDrift(quote, f.client, SLOT));
  }
  assert.deepEqual(f.state.requestedLimits, ["45", "45", "45", "45", "45"]);
  assert.equal(f.state.sent, 0);
});

for (const slippage of [0, 1, 40, 45, 51, 150, 199]) test("a " + slippage + " bps draft survives both device reads", async () => {
  const f = fixture();
  const input = { ...f.input, slippage, draftSlippage: slippage };
  const quote = await loadQuote(f.rpc, input, f.client);
  const expected = (34_737_528n * BigInt(10_000 - slippage) / 10_000n).toString();
  assert.equal(quote.built.frozenMinOutRaw, expected);
  const review = await prepareReview(f.rpc, quote, CREATOR);
  const checked = await recheckReview(f.rpc, review, f.client, h => f.rpc.checkBlockhashExpiry(h));
  assert.deepEqual(checked.bytes, review.verified.checked.bytes);
  assert.deepEqual(f.state.requestedLimits, [String(slippage), String(slippage)]);
  assert.equal(f.state.sent, 0);
});

test("a split sale pins the selected account and slot through the last paired device check", async () => {
  const f = fixture(false, CREATOR, false, undefined, 4_000_000n);
  const sellAccount = { address: f.source, program: TOKEN_PROGRAM, totalRaw: "12000000", slot: SLOT + 10 };
  const input = { ...f.input, sellAccount };
  const quote = await loadQuote(f.rpc, input, f.client);
  assert.ok(quote.snapshot.slot >= sellAccount.slot);
  assert.equal(f.state.requestedAmount, "2000000");
  const review = await prepareReview(f.rpc, quote, CREATOR);
  assert.equal(review.vault.sell.address, sellAccount.address);
  assert.equal(review.vault.sell.amount, 4000000n);
  assert.equal(review.verified.action.sellAmount, "2");
  assert.equal(review.verified.action.minBuyAmount, "0.03456384");
  f.state.sourceChanged = true; // Still enough for this sale, but no longer the reviewed balance.
  await assert.rejects(recheckReview(f.rpc, review, f.client, h => f.rpc.checkBlockhashExpiry(h)), /balance differs/);
  assert.equal(f.state.sent, 0);
});

test("account evidence cannot authorize a different address, program, aggregate or stale read", async () => {
  const f = fixture(false, CREATOR, false, undefined, 4_000_000n);
  const sellAccount = { address: f.source, program: TOKEN_PROGRAM, totalRaw: "12000000", slot: SLOT };
  const input = { ...f.input, sellAccount };
  await assert.rejects(loadQuote(f.rpc, { ...input, sellAccount: { ...sellAccount, slot: -1 } }, f.client), /changed/);
  assert.equal(f.state.quotes, 0);
  await assert.rejects(loadQuote(f.rpc, { ...input, sellAccount: { ...sellAccount, address: f.destination } }, f.client), /changed/);
  const wrongProgram = await loadQuote(f.rpc, { ...input, sellAccount: { ...sellAccount, program: TOKEN_2022_PROGRAM } }, f.client);
  await assert.rejects(prepareReview(f.rpc, wrongProgram, CREATOR), /account changed/);
  const total = await loadQuote(f.rpc, { ...input, sellBalance: sellAccount.totalRaw }, f.client);
  await assert.rejects(prepareReview(f.rpc, total, CREATOR), /balance differs/);
  const read = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = addresses => read(addresses);
  await assert.rejects(loadQuote(f.rpc,
    { ...input, sellAccount: { ...sellAccount, slot: f.state.bankSlot + 1 } }, f.client), EndpointMismatchError);
  assert.equal(f.state.inner, 0);
  assert.equal(f.state.sent, 0);
});

for (const routed of [false, true]) test(`proposal stores one ${routed ? "routed" : "direct"} swap for the entered amount and floor`, async () => {
  const f = fixture(routed);
  const quote = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, quote, CREATOR);
  const tx = review.verified.checked;
  assert.equal(tx.action, "vault.create");
  assert.deepEqual(tx.squads.map(s => s.name), ["vault_transaction_create", "proposal_create"]);
  const carried = tx.squads[0]!.innerMessage!;
  assert.equal(carried.addressTableLookups.length, routed ? 2 : 0);
  const swaps = decompileStoredMessage(encodeVaultMessage(carried), { encoding: "compact", lookupTables: review.vault.tables })
    .filter(i => i.programId === JUPITER_AGGREGATOR_PROGRAM_ID);
  assert.equal(swaps.length, 1);
  const decode = decodeSwapDetails(swaps[0]!, { tokenAccounts: new Map([
    [f.source, { mint: USDC_MINT, decimals: 6 }], [f.destination, { mint: WSOL_MINT, decimals: 9 }],
  ]) });
  assert.equal(decode?.user, f.vault);
  assert.equal(decode?.action.sellAmount, "2");
  const expected = routed ? "0.034567264" : "0.03456384";
  assert.equal(decode?.action.minBuyAmount, expected);
  assert.equal(decode?.slippageBps, 50);
  assert.equal(review.verified.action.minBuyAmount, expected);
  assert.equal(review.effects.rent, 0n);
  assert.equal(review.cost.lamports, "5000000");
  const checked = await recheckReview(f.rpc, review, f.client, height => f.rpc.checkBlockhashExpiry(height));
  assert.deepEqual(checked.bytes, tx.bytes);
  assert.equal(f.state.sent, 0);
});

test("disallow two endpoints on the same provider", async () => {
  const f = fixture();
  const original = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (...args) => {
    const value = await original(...args);
    value.read.endpoints = ["https://a.one.test", "https://b.one.test"];
    return value;
  };
  await assert.rejects(() => verified(f.rpc, [f.multisig]), EndpointMismatchError);
});

test("stale quotes, modified instruction amounts and unverified venues are refused", async () => {
  for (const which of ["stale", "future", "tamper", "noDex"] as const) {
    const f = fixture();
    f.state[which] = true;
    await assert.rejects(() => loadQuote(f.rpc, f.input, f.client), /expired|disagree|allow-list|DEX/i);
    assert.equal(f.state.inner, 0);
  }
});

for (const which of ["disagree", "wrongMint", "low", "fail"] as const) test("block the review on " + which, async () => {
  const f = fixture();
  const q = await loadQuote(f.rpc, f.input, f.client);
  f.state[which] = true;
  await assert.rejects(() => prepareReview(f.rpc, q, CREATOR), /mismatch|differ|decimals|simulation|simulated/i);
  assert.equal(f.state.sent, 0);
});

for (const which of ["moved", "disagree", "drift", "changedInstruction", "wrongRoute", "low", "moreRent", "stale", "lastRead", "expiry"] as const) {
  test("hold completion refuses " + which, async () => {
    const f = fixture();
    const q = await loadQuote(f.rpc, f.input, f.client);
    const review = await prepareReview(f.rpc, q, CREATOR);
    if (which === "lastRead") f.state.changeAt = f.state.fullReads + 2;
    else if (which === "expiry") q.started -= 31_000;
    else f.state[which] = true;
    await assert.rejects(() => recheckReview(f.rpc, review, f.client, height => f.rpc.checkBlockhashExpiry(height)), /changed|mismatch|differ|match|simulat|expired/i);
    assert.equal(f.state.sent, 0);
  });
}

test("an improved quote cannot replace the frozen proposal, and altered bytes never verify", async () => {
  const f = fixture();
  const q = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, q, CREATOR);
  f.state.reprice = true;
  const held = await recheckReview(f.rpc, review, f.client, height => f.rpc.checkBlockhashExpiry(height));
  assert.deepEqual(held.bytes, review.verified.checked.bytes);
  const altered = Uint8Array.from(held.bytes);
  altered[altered.length - 3] = 1;
  assert.throws(() => verifyProposal(q, review.vault, { ...review.prepared, txB64: Buffer.from(altered).toString("base64") }));
});

test("shared reads cannot mask a change on the post-simulation read", async t => {
  const { shareReads } = await import("@opensquadron/solana");
  shareReads(true);
  t.after(() => shareReads(false));
  const f = fixture();
  const q = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, q, CREATOR);
  const previous = f.state.fullReads;
  f.state.changeAt = previous + 2;
  await assert.rejects(() => recheckReview(f.rpc, review, f.client, height => f.rpc.checkBlockhashExpiry(height)), /changed/);
  assert.equal(f.state.fullReads, previous + 2);
  assert.ok(f.state.bankSlot > review.effects.slot);
  assert.equal(f.state.sent, 0);
});

test("refuse expired blockhash before wallet handoff", async () => {
  const f = fixture();
  const q = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, q, CREATOR);
  f.state.expired = true;
  await assert.rejects(() => recheckReview(f.rpc, review, f.client, height => f.rpc.checkBlockhashExpiry(height)), /expired/);
});

test("the displayed vault address and source balance must match the verified accounts", async () => {
  const f = fixture();
  await assert.rejects(() => loadQuote(f.rpc, { ...f.input, vault: CREATOR }, f.client), /changed/);
  assert.equal(f.state.quotes, 0);
  const q = await loadQuote(f.rpc, { ...f.input, sellBalance: "12230000001" }, f.client);
  await assert.rejects(() => prepareReview(f.rpc, q, CREATOR), /balance differs/);
  assert.equal(f.state.inner, 0);
});

test("a change or expiry during a wallet prompt blocks subsequent submission", async t => {
  const { shareReads } = await import("@opensquadron/solana");
  shareReads(true);
  t.after(() => shareReads(false));
  const f = fixture();
  const check = (height: number) => f.rpc.checkBlockhashExpiry(height);
  const q = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, q, CREATOR);
  const { slot } = await recheckReview(f.rpc, review, f.client, check);
  f.state.moved = true;
  await assert.rejects(() => verifyCurrentState(f.rpc, review, check, slot), /changed/);
  f.state.expired = true;
  await assert.rejects(() => verifyCurrentState(f.rpc, review, check, slot), /expired/);
  assert.equal(f.state.sent, 0);
});

test("native sells account for rent, with or without a wrapped SOL account left open", async () => {
  // Exercise the balance accounting alone using the two real vault accounts in reverse.
  const f = fixture();
  const q = await loadQuote(f.rpc, f.input, f.client);
  const { vault: before } = await prepareReview(f.rpc, q, CREATOR);
  const vault = { ...before, sell: before.buy, buy: before.sell };
  const raw = "1000000000";
  const quoted = "61700000";
  const expected = { raw, quoted, minimum: "61391500", closesWrappedSol: false };
  const usdc = before.sell.account!;
  const credit = Buffer.from(usdc.dataB64, "base64");
  credit.writeBigUInt64LE(before.sell.amount + BigInt(quoted), 64);
  const credited = { ...usdc, dataB64: credit.toString("base64") };
  const debit = { ...before.native, lamports: (BigInt(before.native.lamports) - BigInt(raw)).toString() };
  assert.deepEqual(verifyEffects(vault, [debit, null, credited], { ...expected, closesWrappedSol: true }), { rent: 0n, received: quoted });
  assert.throws(() => verifyEffects(vault, [debit, null, credited], expected), /simulated/i);
  const rent = 2039280n;
  const data = Buffer.alloc(165);
  data.set(new PublicKey(WSOL_MINT).toBytes());
  data.set(new PublicKey(f.vault).toBytes(), 32);
  data[108] = 1;
  data.writeUInt32LE(1, 109);
  data.writeBigUInt64LE(rent, 113);
  const empty = { ...usdc, address: f.destination, lamports: rent.toString(), dataB64: data.toString("base64") };
  const lessRent = { ...debit, lamports: (BigInt(debit.lamports) - rent).toString() };
  assert.deepEqual(verifyEffects(vault, [lessRent, empty, credited], expected), { rent, received: quoted });
  data.writeBigUInt64LE(1n, 64);
  assert.throws(() => verifyEffects(vault, [lessRent, { ...empty, dataB64: data.toString("base64") }, credited], expected), /simulated/i);
});

test("SOL input wraps only the exact sell amount, synchronizes and closes back to the vault", async () => {
  const f = fixture(false, CREATOR, true);
  const quote = await loadQuote(f.rpc, f.input, f.client);
  const review = await prepareReview(f.rpc, quote, CREATOR);
  assert.equal(review.verified.action.sell.mint, "SOL");
  assert.equal(review.verified.action.sellAmount, "0.01");
  assert.equal(review.verified.action.minBuyAmount, "0.572999");
  assert.equal(review.effects.rent, 0n);
  assert.equal(quote.built.plan.instructions.length, 6);
  assert.equal(f.state.sent, 0);
});

for (const corruption of ["wrongProgram", "wrongToken", "wrongTick", "forgedTable"] as const) {
  test("paired RPCs cannot authorize an invalid " + corruption, async () => {
    const f = fixture(true);
    const q = await loadQuote(f.rpc, f.input, f.client);
    f.state[corruption] = true;
    await assert.rejects(() => prepareReview(f.rpc, q, CREATOR));
    assert.equal(f.state.inner, 0);
    assert.equal(f.state.sent, 0);
  });
}

test("an account receipt is bound to the exact presence tag and data", async () => {
  const f = fixture();
  const original = f.rpc.readVerified.bind(f.rpc);
  f.rpc.readVerified = async (...params) => {
    const result = await original(...params);
    result.read.accounts[0]!.dataHash = "0".repeat(64);
    return result;
  };
  await assert.rejects(() => verified(f.rpc, [f.multisig]), EndpointMismatchError);
});
