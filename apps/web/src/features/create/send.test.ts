/**
 * Unit tests for S04 creation send/re-send/expiry helper (`send.ts`):
 * - Sends identical signed bytes to BOTH endpoints initially and re-sends on interval when dropped
 * - Stops re-sending once seen on chain (`processed`/`confirmed`)
 * - Confirms across both endpoints (or single endpoint + two-endpoint verified multisig account)
 * - Declares expiry only when both endpoints agree blockHeight > lastValidBlockHeight AND final
 *   signature status + multisig account rechecks show it did not land
 * - Stops immediately on unanimous deterministic preflight refusal (not "already been processed")
 * - Handles on-chain failure, timeout (`undecided`), and safe `resumeOnly` reconciliation
 */
import "../../data/live/runtime.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, Rpc, SendOptions, Sig, SignatureStatus } from "@opensquadron/contracts";
import { RpcError } from "@opensquadron/solana";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import type { DeviceRpc } from "./engine.ts";
import { isDefinitePreflightRefusal, sendAndConfirmCreate, signatureOf } from "./send.ts";

const SIG: Sig = "5CreateSig111111111111111111111111111111111111111111111111111111111111111111111111111111";
const MULTISIG: Address = Keypair.generate().publicKey.toBase58();
const SIGNED_B64 = Buffer.from("signed-create-wire-bytes-v1").toString("base64");

function makeEndpoint(
  name: string,
  handlers: {
    send?: (txB64: string, o?: SendOptions) => Promise<Sig>;
    status?: (sigs: Sig[]) => Promise<(SignatureStatus | null)[]>;
  } = {},
) {
  const sent: { txB64: string; options: SendOptions | undefined }[] = [];
  const rpc: Rpc = {
    endpoint: `https://${name}.test`,
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async (addrs) => ({
      accounts: addrs.map(() => null),
      read: { match: true, endpoints: ["https://ep1.test", "https://ep2.test"], accounts: [] },
    }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500, slot: 600 }),
    simulate: async () => ({ err: null, logs: [], slot: 600 }),
    send: async (txB64, o) => {
      sent.push({ txB64, options: o });
      if (handlers.send) return handlers.send(txB64, o);
      return SIG;
    },
    getSignatureStatuses: async (sigs) => {
      if (handlers.status) return handlers.status(sigs);
      return sigs.map(() => null);
    },
  };
  return { rpc, sent };
}

function makeDeviceRpc(options: {
  expiry?: () => Promise<BlockhashExpiryDecision>;
  multisigExists?: () => boolean;
} = {}): DeviceRpc {
  return {
    endpoint: "https://ep1.test",
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async (addrs) => ({
      accounts: addrs.map((address) =>
        options.multisigExists?.()
          ? { address, owner: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf", lamports: "1656080", dataB64: "", executable: false, slot: 600 }
          : null,
      ),
      read: { match: true, endpoints: ["https://ep1.test", "https://ep2.test"], accounts: [] },
    }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500, slot: 600 }),
    simulate: async () => ({ err: null, logs: [], slot: 600 }),
    send: async () => SIG,
    getSignatureStatuses: async (sigs) => sigs.map(() => null),
    confirm: async (signature) => ({ signature, slot: 600, err: null, confirmationStatus: "confirmed" }),
    checkBlockhashExpiry: async () =>
      options.expiry
        ? options.expiry()
        : { state: "valid", blockHeight: 450, heights: [450, 450], slots: [600, 600], endpoints: ["https://ep1.test", "https://ep2.test"] },
  };
}

test("re-sends the identical signed bytes to both endpoints when dropped until confirmed on both", async () => {
  let clock = 0;
  let polls = 0;
  const ep1 = makeEndpoint("ep1", {
    status: async () => {
      polls += 1;
      // Dropped until after 2nd broadcast round (at t >= 4000ms)
      return [clock >= 4_500 ? { signature: SIG, slot: 610, err: null, confirmationStatus: "confirmed" } : null];
    },
  });
  const ep2 = makeEndpoint("ep2", {
    status: async () => [clock >= 4_500 ? { signature: SIG, slot: 610, err: null, confirmationStatus: "confirmed" } : null],
  });
  const rpc = makeDeviceRpc();

  const res = await sendAndConfirmCreate({
    rpc,
    endpoints: [ep1.rpc, ep2.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    resendIntervalMs: 2_000,
    pollIntervalMs: 500,
    timeoutMs: 15_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(res.kind, "confirmed");
  assert.ok(polls >= 3);
  // Initial send at t=0, resend #1 at t=2000, resend #2 at t=4000 -> 3 sends to EACH endpoint!
  assert.equal(ep1.sent.length, 3);
  assert.equal(ep2.sent.length, 3);
  // Every single broadcast carried the exact identical signed bytes.
  for (const entry of [...ep1.sent, ...ep2.sent]) {
    assert.equal(entry.txB64, SIGNED_B64);
    assert.equal(entry.options?.maxRetries, 0);
  }
  assert.equal(ep1.sent[0]!.options?.skipPreflight, undefined);
  assert.equal(ep1.sent[1]!.options?.skipPreflight, true);
  assert.equal(ep2.sent[1]!.options?.skipPreflight, true);
});

test("stops re-sending once the transaction is seen as processed on either endpoint", async () => {
  let clock = 0;
  const ep1 = makeEndpoint("ep1", {
    status: async () => {
      if (clock >= 5_000) return [{ signature: SIG, slot: 612, err: null, confirmationStatus: "confirmed" }];
      if (clock >= 500) return [{ signature: SIG, slot: 612, err: null, confirmationStatus: "processed" }];
      return [null];
    },
  });
  const ep2 = makeEndpoint("ep2", {
    status: async () => [clock >= 5_000 ? { signature: SIG, slot: 612, err: null, confirmationStatus: "confirmed" } : null],
  });
  const res = await sendAndConfirmCreate({
    rpc: makeDeviceRpc(),
    endpoints: [ep1.rpc, ep2.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    resendIntervalMs: 2_000,
    pollIntervalMs: 500,
    timeoutMs: 15_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(res.kind, "confirmed");
  // Seen at t=500 before resendIntervalMs=2000 -> never re-sent!
  assert.equal(ep1.sent.length, 1);
  assert.equal(ep2.sent.length, 1);
});

test("declares expired only when both endpoints agree blockHeight > lastValidBlockHeight and final recheck is empty", async () => {
  let clock = 0;
  const ep1 = makeEndpoint("ep1");
  const ep2 = makeEndpoint("ep2");
  const rpc = makeDeviceRpc({
    expiry: async () =>
      clock >= 3_000
        ? { state: "expired", blockHeight: 505, heights: [505, 506], slots: [620, 621], endpoints: ["https://ep1.test", "https://ep2.test"] }
        : { state: "valid", blockHeight: 495, heights: [495, 496], slots: [610, 611], endpoints: ["https://ep1.test", "https://ep2.test"] },
  });

  const res = await sendAndConfirmCreate({
    rpc,
    endpoints: [ep1.rpc, ep2.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    resendIntervalMs: 2_000,
    pollIntervalMs: 500,
    timeoutMs: 15_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(res.kind, "expired");
  if (res.kind === "expired") assert.equal(res.blockHeight, 505);
  assert.equal(ep1.sent.length, 2);
  assert.equal(ep2.sent.length, 2);
});

test("never falsely declares expired when the multisig account landed on chain by the final recheck", async () => {
  let clock = 0;
  const ep1 = makeEndpoint("ep1");
  const ep2 = makeEndpoint("ep2");
  const rpc = makeDeviceRpc({
    expiry: async () => ({
      state: "expired",
      blockHeight: 505,
      heights: [505, 506],
      slots: [620, 621],
      endpoints: ["https://ep1.test", "https://ep2.test"],
    }),
    multisigExists: () => true,
  });

  const res = await sendAndConfirmCreate({
    rpc,
    endpoints: [ep1.rpc, ep2.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(res.kind, "confirmed");
});

test("stops immediately on unanimous deterministic preflight refusal, but continues on transient or already-processed errors", async () => {
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "Transaction simulation failed: insufficient lamports")), true);
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "This transaction has already been processed")), false);
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "Blockhash not found")), false);

  const ep1Refuse = makeEndpoint("ep1", {
    send: async () => {
      throw new RpcError(-32002, "Transaction simulation failed: insufficient lamports");
    },
  });
  const ep2Refuse = makeEndpoint("ep2", {
    send: async () => {
      throw new RpcError(-32002, "Transaction simulation failed: insufficient lamports");
    },
  });
  const refused = await sendAndConfirmCreate({
    rpc: makeDeviceRpc(),
    endpoints: [ep1Refuse.rpc, ep2Refuse.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
  });
  assert.equal(refused.kind, "preflightRefused");
  assert.equal(ep1Refuse.sent.length, 1);
  assert.equal(ep2Refuse.sent.length, 1);

  // If ep1 rejects with "already been processed" and ep2 times out, we keep polling and confirm!
  let clock = 0;
  const ep1Already = makeEndpoint("ep1", {
    send: async () => {
      throw new RpcError(-32002, "This transaction has already been processed");
    },
    status: async () => [{ signature: SIG, slot: 615, err: null, confirmationStatus: "confirmed" }],
  });
  const ep2Timeout = makeEndpoint("ep2", {
    send: async () => {
      throw new Error("network timeout");
    },
    status: async () => [{ signature: SIG, slot: 615, err: null, confirmationStatus: "confirmed" }],
  });
  const recovered = await sendAndConfirmCreate({
    rpc: makeDeviceRpc(),
    endpoints: [ep1Already.rpc, ep2Timeout.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.equal(recovered.kind, "confirmed");
});

test("returns undecided on timeout before expiry, and resumeOnly checks status before re-sending", async () => {
  let clock = 0;
  const ep1 = makeEndpoint("ep1");
  const ep2 = makeEndpoint("ep2");
  const undecided = await sendAndConfirmCreate({
    rpc: makeDeviceRpc(),
    endpoints: [ep1.rpc, ep2.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    resendIntervalMs: 2_000,
    pollIntervalMs: 500,
    timeoutMs: 1_500,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.equal(undecided.kind, "undecided");

  // Resume when the tx landed in the meantime: confirms with 0 additional sends!
  const ep1Landed = makeEndpoint("ep1", {
    status: async () => [{ signature: SIG, slot: 625, err: null, confirmationStatus: "confirmed" }],
  });
  const ep2Landed = makeEndpoint("ep2", {
    status: async () => [{ signature: SIG, slot: 625, err: null, confirmationStatus: "confirmed" }],
  });
  const resumed = await sendAndConfirmCreate({
    rpc: makeDeviceRpc(),
    endpoints: [ep1Landed.rpc, ep2Landed.rpc],
    signedB64: SIGNED_B64,
    signature: SIG,
    multisig: MULTISIG,
    lastValidBlockHeight: 500,
    resumeOnly: true,
  });
  assert.equal(resumed.kind, "confirmed");
  assert.equal(ep1Landed.sent.length, 0);
  assert.equal(ep2Landed.sent.length, 0);
});

test("signatureOf extracts fee-payer base58 signature only when slot 0 is signed", () => {
  const payer = Keypair.generate();
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 })],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  assert.equal(signatureOf(tx), null);
  tx.sign([payer]);
  const sig = signatureOf(tx);
  assert.ok(sig !== null);
  assert.match(sig, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
});
