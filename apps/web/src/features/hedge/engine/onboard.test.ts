import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Rpc } from "@opensquadron/contracts";
import type { BuildRegisterIxsResponse, OnboardingFetchFn } from "@opensquadron/venue-phoenix";
import { makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { confirmPhoenixRegistration, registerPhoenixVault, RegistrationFailed, RegistrationPending, setUpPhoenixVault } from "./onboard.ts";

const recording = JSON.parse(readFileSync(
  new URL("../../../../../../packages/venue-phoenix/src/write/fixtures/onboarding-x1a.json", import.meta.url), "utf8",
)) as {
  vault: string; feePayer: string; traderPda: string;
  buildRegisterResponse: BuildRegisterIxsResponse;
  sendRegisterResponse: Record<string, unknown> & { signature: string };
};

function rpcWithTraderAfter(reads: number, signatureErr: string | null = null): Rpc & { reads: () => number } {
  let n = 0;
  const trader: AccountInfo = makeTraderAccount({ collateralQuoteLots: 0n });
  return {
    endpoint: "offline",
    reads: () => n,
    getAccount: async (address: string) => (address === recording.traderPda && ++n > reads ? trader : null),
    getSignatureStatuses: async (sigs: string[]) => sigs.map((signature) => ({ signature, slot: 1, confirmationStatus: "confirmed", err: signatureErr })),
    getLatestBlockhash: async () => ({ blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 300_000_000, slot: 1 }),
  } as unknown as Rpc & { reads: () => number };
}

function fakeFetch(submitStatus = 200) {
  const calls: { url: string; body: unknown }[] = [];
  const fn: OnboardingFetchFn = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/build-register-ixs")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(recording.buildRegisterResponse) };
    }
    const ok = submitStatus >= 200 && submitStatus < 300;
    return { ok, status: submitStatus, text: async () => (ok ? JSON.stringify(recording.sendRegisterResponse) : "service unavailable") };
  };
  return { fn, calls };
}

/** A wallet that fills the fee payer's signature slot and changes nothing else. */
async function walletSign(tx: VersionedTransaction): Promise<VersionedTransaction> {
  tx.signatures[0] = new Uint8Array(64).fill(7);
  return tx;
}

const fixedClock = () => {
  let t = 1_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
};

test("registration: wallet pays, Phoenix co-signs and submits, then the trader account finalizes", async () => {
  const rpc = rpcWithTraderAfter(2);
  const { fn, calls } = fakeFetch();
  const seenPayers: string[] = [];
  const clock = fixedClock();
  const out = await registerPhoenixVault({
    rpc, vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...clock,
    signTransaction: async (tx) => { seenPayers.push(tx.message.staticAccountKeys[0]!.toBase58()); return walletSign(tx); },
  });
  assert.equal(out.signature, recording.sendRegisterResponse.signature);
  assert.deepEqual(seenPayers, [recording.feePayer]);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.url, /\/v1\/exchange\/build-register-ixs$/);
  assert.deepEqual(calls[0]!.body, { traderAuthority: recording.vault, txFeePayer: recording.feePayer, maxPositions: 32 });
  assert.match(calls[1]!.url, /\/v1\/exchange\/send-register-ixs$/);
  const body = calls[1]!.body as Record<string, unknown>;
  assert.equal(body.traderAuthority, recording.vault);
  assert.equal(body.txFeePayer, recording.feePayer);
  assert.equal(body.traderPdaIndex, 0);
  assert.equal(typeof body.transaction, "string");
  assert.equal(rpc.reads(), 3, "confirm read until the trader account appeared");
});

test("registration stops when the wallet changes the message, before anything is submitted", async () => {
  const { fn, calls } = fakeFetch();
  await assert.rejects(registerPhoenixVault({
    rpc: rpcWithTraderAfter(0), vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...fixedClock(),
    signTransaction: async (tx) => {
      const m = TransactionMessage.decompile(tx.message);
      m.recentBlockhash = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
      const changed = new VersionedTransaction(m.compileToV0Message());
      return walletSign(changed);
    },
  }), /wallet changed the transaction/);
  assert.equal(calls.length, 1, "only the build request was made");
});

test("registration shows Phoenix's status when the submit is refused", async () => {
  const { fn } = fakeFetch(503);
  await assert.rejects(registerPhoenixVault({
    rpc: rpcWithTraderAfter(0), vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...fixedClock(), signTransaction: walletSign,
  }), /answered 503/);
});

test("registration says so when the trader account does not finalize in time", async () => {
  const { fn } = fakeFetch();
  await assert.rejects(registerPhoenixVault({
    rpc: rpcWithTraderAfter(1_000), vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...fixedClock(), signTransaction: walletSign,
  }), /has not finalized yet/);
});

test("finality past the deadline keeps the submitted registration; Try again confirms it without a new signature", async () => {
  // 90 s at 2 s polls is 46 reads; the trader account appears on read 50.
  const rpc = rpcWithTraderAfter(49);
  const { fn, calls } = fakeFetch();
  let signatures = 0;
  const sign = async (tx: VersionedTransaction) => { signatures++; return walletSign(tx); };
  const clock = fixedClock();
  let statusReads = 0;
  const onboarded = async () => { statusReads++; return false; };
  const base = { rpc, vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...clock, signTransaction: sign, onboarded };

  const first = await setUpPhoenixVault(base).then(() => assert.fail("finalized too early"), (e: unknown) => e);
  assert.ok(first instanceof RegistrationPending);
  assert.equal(first.signature, recording.sendRegisterResponse.signature);
  assert.match(first.message, /has not finalized yet/);
  assert.equal(statusReads, 1, "the status is read again on the failure");

  const again = await setUpPhoenixVault({ ...base, submitted: first.signature });
  assert.equal(again.signature, recording.sendRegisterResponse.signature);
  assert.equal(signatures, 1, "the wallet signed once");
  assert.equal(calls.length, 2, "one build and one submit: Try again built nothing new");
  assert.equal(statusReads, 2, "Try again read the status before the trader account");
});

test("Try again succeeds from the status alone when it now reads onboarded", async () => {
  const rpc = rpcWithTraderAfter(1_000);
  const { fn, calls } = fakeFetch();
  const out = await setUpPhoenixVault({
    rpc, vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...fixedClock(),
    signTransaction: async () => assert.fail("no new signature"), submitted: "sig-1", onboarded: async () => true,
  });
  assert.equal(out.signature, "sig-1");
  assert.equal(calls.length, 0);
  assert.equal(rpc.reads(), 0);
});

test("a timeout whose status reads onboarded is success", async () => {
  const { fn } = fakeFetch();
  const out = await setUpPhoenixVault({
    rpc: rpcWithTraderAfter(1_000), vault: recording.vault, feePayer: recording.feePayer, fetch: fn, ...fixedClock(),
    signTransaction: walletSign, onboarded: async () => true,
  });
  assert.equal(out.signature, recording.sendRegisterResponse.signature);
});

test("a submitted registration the chain reports failed is not waited on", async () => {
  await assert.rejects(
    confirmPhoenixRegistration({ rpc: rpcWithTraderAfter(1_000, "InstructionError"), vault: recording.vault, signature: "sig-1", ...fixedClock() }),
    (e: unknown) => e instanceof RegistrationFailed && /failed on chain: InstructionError/.test(e.message),
  );
});
