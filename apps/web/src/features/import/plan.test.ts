import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Rpc } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { createBank } from "../send/dev/bank.ts";
import { toTransaction, verifiedReply } from "../send/engine.ts";
import { analyse, broadcastPreparedImport, ImportStop, planImport, prepareImport } from "./plan.ts";
import { transferMessage } from "./check/transfer.ts";

const CREATE_KEY = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const MULTISIG = multisigPda(CREATE_KEY);
const VAULT = vaultPda(MULTISIG, 0);
const TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

test("compute budget instructions are left out and counted", () => {
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, computeBudget: true }), MULTISIG, 0);
  assert.equal(a.leftOut, 2);
  assert.equal(a.instructions.length, 1);
  const plain = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n }), MULTISIG, 0);
  assert.equal(a.payloadHash, plain.payloadHash);
});

test("another fee payer that runs nothing is dropped; the vault pays inside the proposal", () => {
  const other = Keypair.generate().publicKey.toBase58();
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, payer: other }), MULTISIG, 0);
  assert.equal(a.payloadHash, analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n }), MULTISIG, 0).payloadHash);
});

test("a signer other than the vault stops the import and names the key", () => {
  const other = Keypair.generate().publicKey;
  const message = transferMessage({ vault: other.toBase58(), to: TO, lamports: 5n });
  assert.throws(() => analyse(message, MULTISIG, 0), (e: unknown) => e instanceof ImportStop && e.code === "outsideSigner" && e.key === other.toBase58());
});

test("a message of compute budget instructions only has nothing to run", () => {
  const message = transferMessage({ vault: VAULT, to: TO, lamports: 5n, computeBudget: true, omitTransfer: true });
  assert.throws(() => analyse(message, MULTISIG, 0), (e: unknown) => e instanceof ImportStop && e.code === "nothingToRun");
});

test("FIX-SEND2: import proposal broadcasts through the shared broadcaster, watches same signature while undecided, and rebuilds on fresh index after expiry", async () => {
  const signer = Keypair.generate();
  const bank = createBank({
    createKey: CREATE_KEY,
    threshold: 1,
    timeLock: 0,
    members: [{ key: signer.publicKey.toBase58(), mask: 7 }],
    rentCollector: null,
    vaultLamports: 10_000_000_000n,
    tokens: [],
  }, { confirmDelayMs: 0 });
  const analysis = analyse(transferMessage({ vault: bank.vault, to: TO, lamports: 100_000n }), bank.multisig, 0);
  const input = { multisig: bank.multisig, vaultIndex: 0, creator: signer.publicKey.toBase58() };
  const planned = await planImport(bank.rpc, input, analysis);
  const made = await prepareImport(bank.rpc, input, planned, true);
  assert.equal(made.ok, true);
  if (!made.ok) return;
  assert.equal(made.value.intent.transactionIndex, "1");

  const tx = toTransaction(made.value.prepared);
  tx.sign([signer]);
  const entry = verifiedReply(made.value, input.creator, tx);
  assert.ok(entry);
  const { signedB64, signature: sig } = entry;

  let clock = 0;
  let landed = false;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];
  const epA: Rpc = {
    ...bank.rpc,
    endpoint: "https://import-a.test",
    send: async (wire) => {
      primarySent.push(wire);
      if (primarySent.length >= 4) landed = true;
      return sig;
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_020, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...bank.rpc,
    endpoint: "https://import-b.test",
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

  const res = await broadcastPreparedImport({
    rpc: bank.rpc,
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

  // Undecided -> resumeOnly watches same sig with 0 sends until two-endpoint expiry.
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
  const undecided = await broadcastPreparedImport({
    rpc: bank.rpc,
    broadcast: broadcast2,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
  });
  assert.equal(undecided.state, "undecided");
  const sendsBeforeResume = sends2.length;
  expired = true;
  const afterExpiry = await broadcastPreparedImport({
    rpc: bank.rpc,
    broadcast: broadcast2,
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
    resumeOnly: true,
  });
  assert.equal(afterExpiry.state, "expired");
  assert.equal(sends2.length, sendsBeforeResume);

  // If proposal #1 landed on chain, a fresh prepareImport rebuilds on index #2.
  await broadcastPreparedImport({ rpc: bank.rpc, signedB64, signature: sig, lastValidBlockHeight: made.value.prepared.lastValidBlockHeight });
  await assert.rejects(() => prepareImport(bank.rpc, input, planned, true), { code: "changed" });
  const next = await planImport(bank.rpc, input, analysis);
  const rebuilt = await prepareImport(bank.rpc, input, next, true);
  assert.equal(rebuilt.ok, true);
  if (rebuilt.ok) assert.equal(rebuilt.value.intent.transactionIndex, "2");
});
