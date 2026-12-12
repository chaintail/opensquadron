import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import type { Rpc } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { verifyPrepared } from "@opensquadron/txcheck";
import { extractSignature } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { LocalChain } from "../sign/fixture/chain.ts";
import type { LocalScenario } from "../sign/fixture/chain.ts";
import { relocatedData } from "../sign/fixture/world.ts";
import { ClosingRpc } from "./fixture/closing.ts";
import { checkBeforeWallet, createReclaimPort, intentOf, payerSigned, sameMessage, sameReclaim } from "./reclaim.ts";
import type { ReclaimRead } from "./reclaim.ts";

const PAYER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function setup(scenario: LocalScenario = {}) {
  const data = relocatedData();
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: FIXTURE_OBSERVED_AT, scenario: () => scenario });
  const rpc = new ClosingRpc(chain, data.snapshot.multisig);
  const port = createReclaimPort({ rpc, decode: (tx) => chain.recorded(tx).actions });
  return { data, chain, rpc, port, multisig: data.snapshot.multisig };
}

function signed(txB64: string): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
  tx.signatures[0] = new Uint8Array(64).fill(7);
  return Buffer.from(tx.serialize()).toString("base64");
}

async function readOf(port: ReturnType<typeof setup>["port"], multisig: string, index: string): Promise<ReclaimRead> {
  const r = await port.read(multisig, index);
  assert.equal(r.kind, "read");
  return r as ReclaimRead;
}

test("an executed proposal closes: read from both endpoints, built here, accepted by verifyPrepared with what was shown", async () => {
  const { port, multisig, data } = setup();
  const r = await readOf(port, multisig, "4");
  assert.equal(r.status, "executed");
  assert.equal(r.blocked, null);
  assert.equal(r.collector, data.snapshot.rentCollector);
  assert.equal(r.vaultIndex, 0);
  assert.deepEqual(r.actions, data.proposals.find((p) => p.index === "4")!.actions);
  const prepared = await port.prepare(r, PAYER);
  assert.equal(prepared.purpose, "accounts.close");
  const ok = checkBeforeWallet(prepared, PAYER, r);
  assert.equal(ok.ok, true);
});

test("the intent is made from the route and the device read, never from the prepared transaction", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const intent = intentOf(r);
  assert.deepEqual({ ...intent, payloadHash: "" }, { action: "close", multisig, vaultIndex: 0, transactionIndex: "4", payloadHash: "" });
  assert.match(intent.payloadHash, /^[0-9a-f]{64}$/);
  const prepared = await port.prepare(r, PAYER);
  // Another proposal's payload in the intent, another index, another vault, another payer: each is refused.
  const options = { transactionAccount: r.transactionAccount };
  assert.equal(verifyPrepared(prepared, PAYER, { ...intent, payloadHash: "0".repeat(64) }, options).ok, false);
  assert.equal(verifyPrepared(prepared, PAYER, { ...intent, transactionIndex: "3" }, options).ok, false);
  assert.equal(verifyPrepared(prepared, "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", intent, options).ok, false);
  // Without the account the device read, the check refuses rather than trusting the transaction.
  assert.equal(verifyPrepared(prepared, PAYER, intent).ok, false);
});

test("rejected and cancelled proposals close; an approved vault proposal and an open one do not", async () => {
  const { port, multisig } = setup();
  assert.equal((await readOf(port, multisig, "3")).blocked, null);
  assert.equal((await readOf(port, multisig, "2")).blocked, null);
  assert.equal((await readOf(port, multisig, "5")).blocked, "approved");
  assert.equal((await readOf(port, multisig, "6")).blocked, "open");
});

test("a close the chain received leaves nothing to reclaim", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const prepared = await port.prepare(r, PAYER);
  const sent = await port.send(signed(prepared.txB64));
  assert.equal((await port.confirm(sent, prepared.lastValidBlockHeight)).err, null);
  assert.deepEqual(await port.read(multisig, "4"), { kind: "gone" });
  // The other proposals are untouched.
  assert.equal((await readOf(port, multisig, "3")).status, "rejected");
});

test("every closable fixture proposal builds and passes verifyPrepared, whatever its canonical bump", async () => {
  const { port, multisig } = setup();
  for (const index of ["2", "3", "4"]) {
    const r = await readOf(port, multisig, index);
    const prepared = await port.prepare(r, PAYER);
    assert.equal(checkBeforeWallet(prepared, PAYER, r).ok, true, `proposal ${index}`);
  }
});

test("endpoints that disagree stop the read", async () => {
  const { port, multisig } = setup({ mismatch: true });
  const r = await port.read(multisig, "4");
  assert.equal(r.kind, "mismatch");
});

test("a wallet that changed the message or left the payer's slot empty is caught", async () => {
  const { port, multisig } = setup();
  const r = await readOf(port, multisig, "4");
  const prepared = await port.prepare(r, PAYER);
  const checked = Uint8Array.from(Buffer.from(prepared.txB64, "base64"));
  const good = Uint8Array.from(Buffer.from(signed(prepared.txB64), "base64"));
  assert.equal(sameMessage(checked, good), true);
  assert.equal(payerSigned(good), true);
  assert.equal(payerSigned(checked), false);
  const changed = new Uint8Array(good);
  changed[changed.length - 1] = (changed[changed.length - 1]! + 1) & 0xff;
  assert.equal(sameMessage(checked, changed), false);
});

test("FIX-SEND2: reclaim goes through the shared broadcaster, re-sends identical bytes when dropped, and watches same signature while undecided", async () => {
  const { rpc, chain, multisig } = setup();
  let clock = 0;
  let landed = false;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];
  const baseRpc: Rpc = {
    endpoint: rpc.endpoint,
    getAccount: (a, o) => rpc.getAccount(a, o),
    getAccounts: (as, o) => rpc.getAccounts(as, o),
    readVerified: (as, o) => rpc.readVerified(as, o),
    getProgramAccounts: (p, f, o) => rpc.getProgramAccounts(p, f, o),
    getLatestBlockhash: (o) => rpc.getLatestBlockhash(o),
    simulate: (t, o) => rpc.simulate(t, o),
    send: (t, o) => rpc.send(t, o),
    getSignatureStatuses: (s) => rpc.getSignatureStatuses(s),
  };
  const epA: Rpc = {
    ...baseRpc,
    endpoint: "https://reclaim-a.test",
    send: async (wire) => {
      primarySent.push(wire);
      if (primarySent.length >= 4) landed = true;
      return extractSignature(wire) ?? "ReclaimSigA";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_050, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...baseRpc,
    endpoint: "https://reclaim-b.test",
    send: async (wire) => {
      secondarySent.push(wire);
      return extractSignature(wire) ?? "ReclaimSigB";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_050, err: null, confirmationStatus: "confirmed" } : null)),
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

  const port = createReclaimPort({
    rpc,
    broadcast,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 120_000, now: () => clock, sleep: async (ms) => { clock += ms; } },
    decode: (tx) => chain.recorded(tx).actions,
  });

  const r = await readOf(port, multisig, "4");
  const prepared = await port.prepare(r, PAYER);
  const signedB64 = signed(prepared.txB64);
  const sig = extractSignature(signedB64)!;

  const res = await port.broadcast(signedB64, prepared.lastValidBlockHeight, { signature: sig });
  assert.equal(res.state, "confirmed");
  assert.equal(primarySent.length, 4);
  assert.equal(secondarySent.length, 4);
  assert.ok([...primarySent, ...secondarySent].every((w) => w === signedB64));

  // Undecided at cap -> resumeOnly watches same sig with 0 sends until two-endpoint expiry.
  let clock2 = 0;
  let expired = false;
  const sends2: string[] = [];
  const port2 = createReclaimPort({
    rpc,
    broadcast: {
      endpoints: [
        { ...epA, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
        { ...epB, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
      ],
      checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> =>
        expired
          ? { state: "expired", blockHeight: 2_000_000_000, heights: [2_000_000_000, 2_000_000_001], slots: [2_000_000_100, 2_000_000_101], endpoints: [epA.endpoint, epB.endpoint] }
          : { state: "valid", blockHeight: 4_000, heights: [4_000, 4_000], slots: [4_100, 4_100], endpoints: [epA.endpoint, epB.endpoint] },
    },
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    decode: (tx) => chain.recorded(tx).actions,
  });

  const undecided = await port2.broadcast(signedB64, prepared.lastValidBlockHeight, { signature: sig });
  assert.equal(undecided.state, "undecided");
  const sendsBeforeResume = sends2.length;
  expired = true;
  const afterExpiry = await port2.broadcast(signedB64, prepared.lastValidBlockHeight, { signature: sig, resumeOnly: true });
  assert.equal(afterExpiry.state, "expired");
  assert.equal(sends2.length, sendsBeforeResume);
});

test("the verified close must pay rent to the collector on the review sheet", async () => {
  const { port, multisig } = setup();
  const read = await readOf(port, multisig, "4");
  const transaction = await port.prepare(read, PAYER);
  assert.ok(read.collector && read.collector !== PAYER);
  assert.equal(checkBeforeWallet(transaction, PAYER, read).ok, true);
  assert.equal(checkBeforeWallet(transaction, PAYER, { ...read, collector: PAYER }).ok, false);
  assert.equal(checkBeforeWallet(transaction, PAYER, { ...read, collector: null }).ok, false);
});

test("changed evidence or authorization terms require a new rent review", async () => {
  const { port, multisig } = setup();
  const read = await readOf(port, multisig, "4");
  assert.equal(sameReclaim(read, await port.read(multisig, "4")), true);
  for (const difference of [
    { reviewHash: "" }, { status: "cancelled" }, { index: "1" }, { collector: null },
    { stale: !read.stale }, { payload: new Uint8Array() }, { transactionAccount: new Uint8Array() },
    { vaultIndex: 1 }, { endpoints: ["first", "second"] },
  ] satisfies Partial<ReclaimRead>[]) {
    assert.equal(sameReclaim(read, { ...read, ...difference }), false);
  }
  assert.equal(sameReclaim(read, { kind: "gone" }), false);
  assert.equal(sameReclaim(read, { kind: "mismatch", endpoints: read.endpoints }), false);
});
