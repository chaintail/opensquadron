import assert from "node:assert/strict";
import { test } from "node:test";
import { TREASURER as creator, RECIPIENT as recipient } from "./check/constants.ts";
import type { Rpc } from "@opensquadron/contracts";
import { decodeStoredMessage, describe } from "@opensquadron/decode";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "@opensquadron/solana";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { encodeVaultMessage, verifyPrepared } from "@opensquadron/txcheck";
import { Keypair } from "@solana/web3.js";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { createBank } from "./dev/bank.ts";
import { accountRent, broadcastPreparedTransfer, carriedTransfer, EndpointMismatchError, recheckForWallet, planTransfer, prepareCreate, SendStop, simulatePlanned, sameMessage, verifiedReply, toTransaction } from "./engine.ts";
import type { TransferInput } from "./engine.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const usdc = { mint: USDC, symbol: "USDC", decimals: 6 } as const;
const sol = { mint: "SOL", symbol: "SOL", decimals: 9 } as const;
const other = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";

function bank() {
  return createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 2,
    timeLock: 600,
    members: [{ key: creator, mask: 7 }, { key: other, mask: 6 }],
    rentCollector: null,
    vaultLamports: 7_000_000_000n,
    tokens: [{ mint: USDC, decimals: 6, raw: 12_230_000_000n }, { mint: USDC, decimals: 6, raw: 20n, owner: other }],
  });
}

const input = (b: ReturnType<typeof bank>, over: Partial<TransferInput>): TransferInput => ({
  multisig: b.multisig, vaultIndex: 0, creator, asset: usdc, amount: "25", recipient, memo: "", ...over,
});

/** The transfer a built proposal carries, decoded from the checked bytes. */
function carried(checked: { squads: { innerMessage?: Parameters<typeof encodeVaultMessage>[0] }[] }) {
  const inner = checked.squads[0]?.innerMessage;
  assert.ok(inner);
  return decodeStoredMessage(encodeVaultMessage(inner), { encoding: "compact" });
}

test("an SPL transfer to a new recipient: plan, simulate, build, check, decode", async () => {
  const b = bank();
  const i = input(b, { memo: "March payroll" });
  const planned = await planTransfer(b.rpc, i);
  assert.equal(planned.createsAccount, true);
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.equal(sim.verdict, "confirmed", JSON.stringify(sim));
  const source = associatedTokenAddress(b.vault, USDC);
  assert.equal(sim.diffs.find((d) => d.account === source)?.after, "12205000000");
  assert.equal(accountRent(planned, sim), "0.00203928");

  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok, String("ok" in made && !made.ok ? ("refusal" in made ? made.refusal.code + " " + made.refusal.message : made.stop.message) : ""));
  const { checked, intent, prepared } = made.value;
  assert.equal(intent.action, "vault.create");
  assert.equal(intent.transactionIndex, "1");
  assert.equal(checked.feePayer, creator);

  const { actions, flags } = carried(checked);
  const transfer = actions.find((a) => a.kind === "transfer");
  // The decoder names no symbol: it never infers one from an address.
  assert.deepEqual(transfer, { kind: "transfer", asset: { mint: USDC, decimals: 6 }, from: source, to: associatedTokenAddress(recipient, USDC), amount: "25" });
  assert.deepEqual(flags, []);
  assert.equal(describe({ ...transfer!, asset: usdc, to: recipient }).title.startsWith("Send 25 USDC to "), true);
  assert.equal(sameMessage(prepared, toTransaction(prepared)), true);
  assert.deepEqual(carriedTransfer(checked, i, planned), transfer);
  assert.equal(carriedTransfer(checked, { ...i, amount: "26" }, planned), null);
  assert.equal(carriedTransfer(checked, { ...i, recipient: other }, { ...planned, destination: associatedTokenAddress(other, USDC) }), null);
});

test("an SPL transfer to an existing token account carries no account create", async () => {
  const b = bank();
  const first = input(b, {});
  const p1 = await planTransfer(b.rpc, first);
  assert.equal(p1.actions.some((a) => a.kind === "token.account.create"), true);
  const p2 = await planTransfer(b.rpc, input(b, { recipient: other }));
  assert.equal(p2.createsAccount, false);
  assert.deepEqual(p2.actions.map((a) => a.kind), ["transfer"]);
});

test("a source pin cannot supply another instruction key, vault, token program, amount or balance", async () => {
  const b = bank();
  const source = associatedTokenAddress(b.vault, USDC);
  const reviewedSource = { address: source, program: TOKEN_PROGRAM };
  const selected = input(b, { reviewedSource, balanceRaw: "12230000000", reviewedVault: b.vault, minContextSlot: 4000 });
  const plan = await planTransfer(b.rpc, selected);
  const prepared = await prepareCreate(b.rpc, selected, plan, false);
  assert.ok(prepared.ok);
  const { checked } = prepared.value;
  assert.equal(carriedTransfer(checked, selected, plan)?.from, source);
  const changed: TransferInput[] = [
    { ...selected, reviewedSource: { ...reviewedSource, address: other } },
    { ...selected, reviewedSource: { ...reviewedSource, program: TOKEN_2022_PROGRAM } },
    { ...selected, balanceRaw: "12230000001" },
    { ...selected, vaultIndex: 1 },
    { ...selected, minContextSlot: 4001 },
    { ...selected, asset: { ...usdc, decimals: 9 } },
    { ...selected, asset: sol, balanceRaw: "7000000000", amount: "1" },
    { ...selected, amount: "12230", additional: [{ recipient: other, amount: "0.000001" }] },
  ];
  for (const altered of changed) {
    assert.equal(carriedTransfer(checked, altered, plan), null);
    assert.equal((await prepareCreate(b.rpc, altered, plan, false)).ok, false);
    await assert.rejects(planTransfer(b.rpc, altered), SendStop);
  }
  assert.equal(b.sent.length, 0);
});

test("every recipient uses the pinned associated account and a changed balance or freeze stops a fresh review", async () => {
  const b = bank();
  const address = associatedTokenAddress(b.vault, USDC);
  const selected = input(b, { reviewedSource: { address, program: TOKEN_PROGRAM }, balanceRaw: "12230000000",
    reviewedVault: b.vault, amount: "2", additional: [{ recipient: other, amount: "1.000001" }] });
  const plan = await planTransfer(b.rpc, selected);
  const simulation = await simulatePlanned(b.rpc, plan, creator);
  assert.equal(simulation.verdict, "confirmed");
  const prepared = await prepareCreate(b.rpc, selected, plan, false);
  assert.ok(prepared.ok);
  const { actions } = carried(prepared.value.checked);
  assert.deepEqual(actions.filter(a => a.kind === "transfer").map(a => [a.from, a.amount]),
    [[address, "2"], [address, "1.000001"]]);
  const check = () => recheckForWallet(b.rpc, selected, plan, false, simulation, prepared.value);
  await check();
  const src = b.read(address)!;
  for (const [offset, change] of [[64, 1], [108, 3], [0, 1], [32, 1]] as const) {
    const before = src.data[offset]!;
    src.data[offset] = before ^ change;
    await assert.rejects(planTransfer(b.rpc, selected), SendStop);
    await assert.rejects(check(), SendStop);
    src.data[offset] = before;
  }
  src.owner = TOKEN_2022_PROGRAM;
  await assert.rejects(check(), SendStop);
  assert.equal(b.sent.length, 0);
});

test("a SOL transfer and create-and-approve", async () => {
  const b = bank();
  const i = input(b, { asset: sol, amount: "1.5" });
  const planned = await planTransfer(b.rpc, i);
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.equal(sim.verdict, "confirmed", JSON.stringify(sim));
  const made = await prepareCreate(b.rpc, i, planned, true);
  assert.ok(made.ok, String("ok" in made && !made.ok ? ("refusal" in made ? made.refusal.code + " " + made.refusal.message : made.stop.message) : ""));
  assert.equal(made.value.intent.action, "vault.createAndApprove");
  assert.deepEqual(made.value.prepared.squadsInstructions, ["vault_transaction_create", "proposal_create", "proposal_approve"]);
  const transfer = carried(made.value.checked).actions[0];
  assert.deepEqual(transfer, { kind: "transfer", asset: sol, from: b.vault, to: recipient, amount: "1.5" });
});

test("an amount above the balance simulates as unconfirmed, never confirmed", async () => {
  const b = bank();
  const planned = await planTransfer(b.rpc, input(b, { asset: sol, amount: "9" }));
  const sim = await simulatePlanned(b.rpc, planned, creator);
  assert.notEqual(sim.verdict, "confirmed");
});

test("a key that cannot initiate is stopped before anything is built", async () => {
  const b = bank();
  await assert.rejects(planTransfer(b.rpc, input(b, { creator: other })), (e: unknown) => e instanceof SendStop && e.code === "notMember");
});

test("the check refuses a transaction whose message is not the one shown", async () => {
  const b = bank();
  const i = input(b, {});
  const planned = await planTransfer(b.rpc, i);
  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok);
  const other = await planTransfer(b.rpc, input(b, { amount: "26" }));
  const refused = verifyPrepared(made.value.prepared, creator, { ...made.value.intent, payloadHash: other.payloadHash });
  assert.equal(refused.ok, false);
});

test("a plan made for one recipient is never built or accepted for another (QA-03a HIGH-1)", async () => {
  const b = bank();
  const alice = input(b, { asset: sol, amount: "10", recipient });
  const bob = { ...alice, recipient: other };
  const forAlice = await planTransfer(b.rpc, alice);
  // The form now says Bob while the simulation result still holds Alice's plan.
  const made = await prepareCreate(b.rpc, bob, forAlice, false);
  assert.equal(made.ok, false);
  assert.ok(!made.ok && "stop" in made && made.stop.code === "planChanged");
  // Even a plan that claims Bob's input is checked against Bob, from the input alone.
  const built = await prepareCreate(b.rpc, alice, forAlice, false);
  assert.ok(built.ok);
  assert.equal(carriedTransfer(built.value.checked, bob, { ...forAlice, input: bob }), null);
  assert.deepEqual(carriedTransfer(built.value.checked, alice, forAlice)?.to, recipient);
});

test("a token transfer is accepted only to the token account of the entered recipient", async () => {
  const b = bank();
  const i = input(b, {});
  const planned = await planTransfer(b.rpc, i);
  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok);
  assert.ok(carriedTransfer(made.value.checked, i, planned));
  const elsewhere = { ...i, recipient: other };
  assert.equal(carriedTransfer(made.value.checked, elsewhere, { ...planned, input: elsewhere }), null);
});

test("endpoints that disagree inside the proposal builder stop as an endpoint mismatch (QA-03a MEDIUM-3b)", async () => {
  const b = bank();
  const i = input(b, { asset: sol, amount: "1" });
  const planned = await planTransfer(b.rpc, i);
  let multisigReads = 0;
  const rpc = {
    ...b.rpc,
    readVerified: async (list: string[], o?: Parameters<typeof b.rpc.readVerified>[1]) => {
      const r = await b.rpc.readVerified(list, o);
      if (list.includes(b.multisig) && ++multisigReads >= 2) return { accounts: [], read: { ...r.read, match: false } };
      return r;
    },
  };
  await assert.rejects(prepareCreate(rpc, i, planned, false), (e: unknown) => e instanceof EndpointMismatchError);
});

test("FIX-SEND2: send proposal broadcasts through the shared broadcaster, watches same signature while undecided, and rebuilds on fresh index after expiry", async () => {
  const signer = Keypair.generate();
  const payer = signer.publicKey.toBase58();
  const b = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 2,
    timeLock: 60,
    members: [
      { key: payer, mask: 7 },
      { key: "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL", mask: 7 },
    ],
    rentCollector: null,
    vaultLamports: 10_000_000_000n,
    tokens: [],
  }, { confirmDelayMs: 0 });
  const i = { multisig: b.multisig, vaultIndex: 0, creator: payer, asset: sol, amount: "1", recipient: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58", memo: "" };
  const planned = await planTransfer(b.rpc, i);
  const made = await prepareCreate(b.rpc, i, planned, true);
  assert.equal(made.ok, true);
  if (!made.ok) return;
  assert.equal(made.value.intent.transactionIndex, "1");

  const tx = toTransaction(made.value.prepared);
  tx.sign([signer]);
  const entry = verifiedReply(made.value, payer, tx);
  assert.ok(entry);
  const { signedB64, signature: sig } = entry;

  let clock = 0;
  let landed = false;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];
  const epA: Rpc = {
    ...b.rpc,
    endpoint: "https://send-a.test",
    send: async (wire) => {
      primarySent.push(wire);
      if (primarySent.length >= 4) landed = true;
      return sig;
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_020, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...b.rpc,
    endpoint: "https://send-b.test",
    send: async (wire) => {
      secondarySent.push(wire);
      return sig;
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_020, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const broadcast: BroadcastPairClients = {
    endpoints: [epA, epB],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> => ({
      state: "valid",
      blockHeight: 4_000,
      heights: [4_000, 4_000],
      slots: [4_100, 4_100],
      endpoints: [epA.endpoint, epB.endpoint],
    }),
  };

  const res = await broadcastPreparedTransfer({
    rpc: b.rpc,
    broadcast,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 120_000, now: () => clock, sleep: async (ms) => { clock += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
  });
  assert.equal(res.state, "confirmed");
  assert.equal(primarySent.length, 4);
  assert.equal(secondarySent.length, 4);
  assert.ok([...primarySent, ...secondarySent].every((w) => w === signedB64));

  // Undecided -> resumeOnly watches same signature with 0 sends until two-endpoint expiry, then fresh prepareCreate reads fresh index.
  let clock2 = 0;
  let expired = false;
  const sends2: string[] = [];
  const broadcast2: BroadcastPairClients = {
    endpoints: [
      { ...epA, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
      { ...epB, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
    ],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> =>
      expired
        ? { state: "expired", blockHeight: 2_000_000_000, heights: [2_000_000_000, 2_000_000_001], slots: [2_000_000_100, 2_000_000_101], endpoints: [epA.endpoint, epB.endpoint] }
        : { state: "valid", blockHeight: 4_000, heights: [4_000, 4_000], slots: [4_100, 4_100], endpoints: [epA.endpoint, epB.endpoint] },
  };
  const undecided = await broadcastPreparedTransfer({
    rpc: b.rpc,
    broadcast: broadcast2,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
  });
  assert.equal(undecided.state, "undecided");
  const sendsBeforeResume = sends2.length;
  expired = true;
  const afterExpiry = await broadcastPreparedTransfer({
    rpc: b.rpc,
    broadcast: broadcast2,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
    resumeOnly: true,
  });
  assert.equal(afterExpiry.state, "expired");
  assert.equal(sends2.length, sendsBeforeResume);

  // If proposal #1 landed on chain, a fresh prepareCreate rebuilds on index #2 (never collides with #1).
  await broadcastPreparedTransfer({ rpc: b.rpc, signedB64, signature: sig, lastValidBlockHeight: made.value.prepared.lastValidBlockHeight });
  await assert.rejects(prepareCreate(b.rpc, i, planned, true), /changed/);
  const fresh = await planTransfer(b.rpc, i);
  const rebuilt = await prepareCreate(b.rpc, i, fresh, true);
  assert.equal(rebuilt.ok, true);
  if (rebuilt.ok) assert.equal(rebuilt.value.intent.transactionIndex, "2");
});

test("no rounding, u64 wrap, wrong mint precision, self-transfer or token account as recipient", async () => {
  const b = bank();
  for (const over of [
    { amount: "18446744073709.551616" }, { amount: "0.0000001" }, { amount: "0" }, { amount: "-1" },
    { asset: { ...sol, decimals: 6 } }, { asset: { ...usdc, decimals: 5 } },
    { reviewedVault: other }, { recipient: b.vault }, { recipient: b.multisig }, { recipient: associatedTokenAddress(other, USDC) },
    { recipient: "11111111111111111111111111111111" }, { balanceRaw: "1" },
  ]) await assert.rejects(planTransfer(b.rpc, input(b, over)), SendStop);
});

test("an existing ATA under another authority or mint cannot receive this transfer", async () => {
  for (const offset of [0, 32, 108]) {
    const b = bank();
    const data = b.read(associatedTokenAddress(other, USDC))!.data;
    data[offset] = offset === 108 ? 2 : data[offset]! ^ 1;
    await assert.rejects(planTransfer(b.rpc, input(b, { recipient: other })), /token account/);
  }
});

test("a proposal memo cannot differ from the displayed memo", async () => {
  const b = bank();
  const i = input(b, { memo: "Payroll" });
  const planned = await planTransfer(b.rpc, i);
  const made = await prepareCreate(b.rpc, i, planned, false);
  assert.ok(made.ok);
  const different = { ...i, memo: "Other" };
  assert.equal(carriedTransfer(made.value.checked, different, { ...planned, input: different }), null);
});

test("after the hold, only an unchanged confirmed simulation and fresh two-endpoint snapshot authorize the reviewed bytes", async () => {
  const b = bank();
  const i = input(b, { recipient: other });
  const plan = await planTransfer(b.rpc, i);
  const sim = await simulatePlanned(b.rpc, plan, creator);
  const made = await prepareCreate(b.rpc, i, plan, true);
  assert.ok(made.ok);
  const verify = (rpc: Rpc) => recheckForWallet(rpc, i, plan, true, sim, made.value);
  await verify(b.rpc);
  await assert.rejects(verify({ ...b.rpc, simulate: async () => { throw new Error("down"); } }), /simulation/);
  await assert.rejects(verify({ ...b.rpc, readVerified: async (list, options) => {
    const result = await b.rpc.readVerified(list, options);
    if (list.includes(b.multisig)) result.read.match = false;
    return result;
  } }), EndpointMismatchError);

  for (const [address, offset] of [
    [b.multisig, 78], // Next proposal index
    [b.multisig, 72], // Threshold
    [b.multisig, 132], // Creator vote permission
    [USDC, 44],
    [associatedTokenAddress(other, USDC), 32], // Destination owner
    [associatedTokenAddress(b.vault, USDC), 32], // Source owner
  ] as const) {
    const data = b.read(address)!.data;
    const before = data[offset]!;
    data[offset] = offset === 72 ? 1 : before ^ 2;
    if (offset === 132) data[72] = 1;
    await assert.rejects(verify(b.rpc), SendStop, address);
    data[offset] = before;
    if (offset === 132) data[72] = 2;
  }
  b.read(b.vault)!.lamports -= 1n;
  await assert.rejects(verify(b.rpc), /changed/);
  assert.equal(b.sent.length, 0);
});
