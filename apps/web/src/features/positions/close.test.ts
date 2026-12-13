/**
 * The release close path (livePort.ts) on a local bank: a Squads multisig the real builders and
 * `verifyPrepared` run against, plus the Jupiter accounts of one vault position. No network.
 * Regressions for QA-03a BLOCKER-2.
 */
import { test } from "node:test";
import { settings, providers } from "../hedge/fixtures/network.ts";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { PerpPosition, Rpc } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { createBank } from "../send/dev/bank.ts";
import { CloseError } from "./close.ts";
import { createClosePort, watchPendingClose } from "./livePort.ts";
import { withVaultAccounts } from "./testdata.ts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";

import { assertSdkClose, jupiterSource, venueTime } from "./recordings.check.ts";
const data = createFixtureData();

function world() {
  const member = Keypair.generate();
  const bank = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 1,
    timeLock: 0,
    members: [{ key: member.publicKey.toBase58(), mask: 7 }],
    rentCollector: null,
    vaultLamports: 2_000_000_000n,
    tokens: [],
  }, { confirmDelayMs: 0 });
  const raw = data.positions.find((p) => p.venue === "jupiter" && p.symbol === "SOL")!;
  const position: PerpPosition = withVaultAccounts({ ...raw, owner: bank.vault });
  const rpc = jupiterSource(bank.rpc, position);
  const snapshot = { ...data.snapshot, multisig: bank.multisig, transactionIndex: "0", timeLockSec: 0, vaults: [{ index: 0, address: bank.vault }] };
  return { member, bank, position, rpc, snapshot };
}

/** Another proposal lands: the bank moves its index on any send. */
async function landAnother(bank: ReturnType<typeof world>["bank"], member: Keypair) {
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: member.publicKey, recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: member.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message());
  tx.sign([member]);
  await bank.rpc.send(Buffer.from(tx.serialize()).toString("base64"));
}

test("the submitted close retains an exact no-slippage bound, reads custody and rejects a wider request", async () => {
  const w = world();
  const port = createClosePort({ now: venueTime, settings, rpc: w.rpc });
  const exact = await port.build(w.position, w.snapshot, 0);
  assert.equal(exact.maxSlippageBps, 0);
  assert.equal(exact.position.collateralMint, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(exact.position.markPrice, exact.close.limitPrice);
  for (const bps of [101, 0.5, -1]) await assert.rejects(port.build(w.position, w.snapshot, bps), /slippage/);
  assert.equal(w.bank.sent.length, 0);
});

test("draft position changes around the wallet never release a signed transaction", async () => {
  for (const after of [false, true]) {
    const w = world();
    let asked = false;
    const port = createClosePort({ now: venueTime, settings, rpc: w.rpc, signTransaction: async tx => {
      asked = true;
      tx.sign([w.member]);
      return tx;
    } });
    const draft = await port.build(w.position, w.snapshot, 25);
    await assert.rejects(port.submit(draft, w.member.publicKey.toBase58(), {
      acceptsPosition: position => after && !asked && position.account === draft.position.account,
    }), (e: unknown) => e instanceof CloseError && e.failure.kind === "refused");
    assert.equal(asked, after);
    assert.equal(w.bank.sent.length, 0);
  }
});

test("the draft's index comes from both endpoints, not from the cached squadron", async () => {
  const w = world();
  await landAnother(w.bank, w.member);
  const port = createClosePort({ now: venueTime, settings, rpc: w.rpc });
  // The cached snapshot still says index 0.
  const draft = await port.build(w.position, w.snapshot);
  assert.equal(draft.env.transactionIndex, "2");
});

test("a close whose index moved after the draft is refused before the wallet opens", async () => {
  const w = world();
  let walletAsked = false;
  const port = createClosePort({
    now: venueTime, settings, rpc: w.rpc,
    signTransaction: async (tx) => { walletAsked = true; tx.sign([w.member]); return tx; },
  });
  const draft = await port.build(w.position, w.snapshot);
  assert.equal(draft.env.transactionIndex, "1");
  await landAnother(w.bank, w.member);
  const sent = w.bank.sent.length;
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind !== "endpoints" && e.message.length > 0);
  assert.equal(walletAsked, false);
  assert.equal(w.bank.sent.length, sent);
});

test("a wallet that returns another message is refused and nothing is sent", async () => {
  const w = world();
  const attacker = Keypair.generate().publicKey;
  const port = createClosePort({
    now: venueTime, settings, rpc: w.rpc,
    signTransaction: async () => {
      const drain = new VersionedTransaction(new TransactionMessage({
        payerKey: w.member.publicKey, recentBlockhash: PublicKey.default.toBase58(),
        instructions: [SystemProgram.transfer({ fromPubkey: w.member.publicKey, toPubkey: attacker, lamports: 1_000_000_000 })],
      }).compileToV0Message());
      drain.sign([w.member]);
      return drain;
    },
  });
  const draft = await port.build(w.position, w.snapshot);
  const sent = w.bank.sent.length;
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind === "refused" && /changed/.test(e.message));
  assert.equal(w.bank.sent.length, sent);
});

test("an unsigned answer from the wallet is refused", async () => {
  const w = world();
  const port = createClosePort({ now: venueTime, settings, rpc: w.rpc, signTransaction: async (tx) => tx });
  const draft = await port.build(w.position, w.snapshot);
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind === "refused");
});

test("the checked close is signed, sent and confirmed", async () => {
  const w = world();
  const port = createClosePort({ now: venueTime, settings, rpc: w.rpc, signTransaction: async (tx) => { tx.sign([w.member]); return tx; } });
  const draft = await port.build(w.position, w.snapshot);
  const result = await port.submit(draft, w.member.publicKey.toBase58());
  assert.equal(result.index, "1");
  assertSdkClose(draft, w.bank.sent);
});

test("endpoints that disagree stop the close as an endpoint mismatch", async () => {
  const w = world();
  const rpc: Rpc = { ...w.rpc, readVerified: async (a, o) => ({ ...(await w.rpc.readVerified(a, o)), accounts: [], read: { ...(await w.rpc.readVerified(a, o)).read, match: false } }) };
  const port = createClosePort({ now: venueTime, settings, rpc });
  await assert.rejects(port.build(w.position, w.snapshot), (e: unknown) => e instanceof CloseError && e.failure.kind === "endpoints");
});

test("FIX-SEND2: close goes through the shared broadcaster, re-sends identical bytes when dropped, and watches same signature while undecided", async () => {
  const w = world();
  let clock = 0;
  let landed = false;
  let walletCalls = 0;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];

  const epA: Rpc = {
    ...w.rpc,
    endpoint: "https://close-a.test",
    send: async (txB64) => {
      primarySent.push(txB64);
      if (primarySent.length >= 4) landed = true;
      return "CloseSigA111111111111111111111111111111111111111111111111111111111111111111111111111111";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_010, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...w.rpc,
    endpoint: "https://close-b.test",
    send: async (txB64) => {
      secondarySent.push(txB64);
      return "CloseSigB111111111111111111111111111111111111111111111111111111111111111111111111111111";
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_010, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const broadcast: BroadcastPairClients = {
    endpoints: [epA, epB],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> => ({
      state: "valid",
      blockHeight: 3_900,
      heights: [3_900, 3_900],
      slots: [4_000, 4_000],
      endpoints: [epA.endpoint, epB.endpoint],
    }),
  };

  const port = createClosePort({
    now: venueTime, settings,
    rpc: w.rpc,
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
    signTransaction: async (tx) => {
      walletCalls += 1;
      tx.sign([w.member]);
      return tx;
    },
  });

  const draft = await port.build(w.position, w.snapshot);
  const result = await port.submit(draft, w.member.publicKey.toBase58());
  assert.equal(result.index, "1");
  assert.equal(walletCalls, 1, "wallet must only be prompted once while broadcaster re-sends");
  assert.equal(primarySent.length, 4);
  assert.equal(secondarySent.length, 4);
  assert.ok([...primarySent, ...secondarySent].every((b) => b === primarySent[0]));

  // Undecided at cap -> returns CloseError(kind: "undecided", pending) and watchPendingClose re-checks same signature with 0 sends & 0 wallet calls.
  let clock2 = 0;
  let expired = false;
  const sends2: string[] = [];
  const ep2A: Rpc = {
    ...w.rpc,
    endpoint: "https://close-a.test",
    send: async (txB64) => {
      sends2.push(txB64);
      return "CloseSig2A";
    },
    getSignatureStatuses: async (sigs) => sigs.map(() => null),
  };
  const ep2B: Rpc = {
    ...w.rpc,
    endpoint: "https://close-b.test",
    send: async (txB64) => {
      sends2.push(txB64);
      return "CloseSig2B";
    },
    getSignatureStatuses: async (sigs) => sigs.map(() => null),
  };
  const deps2 = {
    now: venueTime, settings,
    rpc: w.rpc,
    broadcast: {
      endpoints: [ep2A, ep2B] as readonly [Rpc, Rpc],
      checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> =>
        expired
          ? { state: "expired", blockHeight: 2_000_000_000, heights: [2_000_000_000, 2_000_000_001], slots: [2_000_000_100, 2_000_000_101], endpoints: [ep2A.endpoint, ep2B.endpoint] }
          : { state: "valid", blockHeight: 3_900, heights: [3_900, 3_900], slots: [4_000, 4_000], endpoints: [ep2A.endpoint, ep2B.endpoint] },
    },
    broadcastOptions: {
      resendIntervalMs: 2_000,
      pollIntervalMs: 2_000,
      expiryPollIntervalMs: 4_000,
      confirmTimeoutMs: 4_000,
      now: () => clock2,
      sleep: async (ms: number) => {
        clock2 += ms;
      },
    },
    signTransaction: async (tx: VersionedTransaction) => {
      walletCalls += 1;
      tx.sign([w.member]);
      return tx;
    },
  };

  let caught: unknown;
  try {
    await createClosePort(deps2).submit(draft, w.member.publicKey.toBase58());
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof CloseError && caught.failure.kind === "undecided");
  const pending = caught.failure.pending;
  assert.deepEqual(Object.keys(pending).sort(), ["index", "lastValidBlockHeight", "signature"]);
  const sendsBeforeWatch = sends2.length;
  const walletBeforeWatch = walletCalls;

  // Watching while still unexpired stays undecided with 0 new sends and 0 wallet calls.
  await assert.rejects(
    watchPendingClose(deps2, pending),
    (e: unknown) => e instanceof CloseError && e.failure.kind === "undecided",
  );
  assert.equal(sends2.length, sendsBeforeWatch);
  assert.equal(walletCalls, walletBeforeWatch);

  // Once both endpoints confirm expiry, watchPendingClose reports expired (error) -> safe for second attempt.
  expired = true;
  await assert.rejects(
    watchPendingClose(deps2, pending),
    (e: unknown) => e instanceof CloseError && e.failure.kind === "error" && /expired/i.test(e.message),
  );
  assert.equal(sends2.length, sendsBeforeWatch);
  assert.equal(walletCalls, walletBeforeWatch);
});

for (const when of ["on review", "during signing"] as const) {
  test(`a position that shrinks ${when} never releases the close`, async () => {
    const w = world();
    let source = w.rpc;
    const changed = jupiterSource(w.bank.rpc, { ...w.position, notionalUsd: "112" });
    let asks = 0, receipts = 0;
    const port = createClosePort({
      now: venueTime, settings, rpc: { ...w.rpc, readVerified: (...args) => source.readVerified(...args) },
      signTransaction: async tx => {
        asks++;
        tx.sign([w.member]);
        source = changed;
        return tx;
      },
    });
    const draft = await port.build(w.position, w.snapshot);
    if (when === "on review") source = changed;
    await assert.rejects(port.submit(draft, w.member.publicKey.toBase58(), { onSigned: () => { receipts++; } }), /position.*changed/);
    assert.equal(asks, when === "on review" ? 0 : 1);
    assert.equal(receipts, 0);
    assert.equal(w.bank.sent.length, 0);
  });
}

for (const kind of ["wallet", "signature", "clock", "index", "provider", "message", "role"] as const) {
  test(`stop a close if ${kind} changes before release`, async () => {
    const w = world();
    let asked = false, receipts = 0, now = venueTime();
    const rpc: Rpc = { ...w.rpc, async readVerified(keys, opts) {
      const result = await w.rpc.readVerified(keys, opts);
      if (kind === "provider" && asked) result.read.endpoints[1] = "replacement";
      return result;
    } };
    const port = createClosePort({ rpc, settings, now: () => now, signTransaction: async tx => {
      asked = true;
      tx.sign([w.member]);
      if (kind === "signature") tx.signatures[0]!.fill(42);
      if (kind === "clock") now += 100_000;
      if (kind === "index") await landAnother(w.bank, w.member);
      return tx;
    } });
    const draft = await port.build(w.position, w.snapshot);
    if (kind === "message") draft.plan.instructions[0]!.dataB64 = "AQ==";
    const proposer = (kind === "role" ? Keypair.generate() : w.member).publicKey.toBase58();
    await assert.rejects(port.submit(draft, proposer, {
      current: () => kind !== "wallet" || !asked,
      onSigned: () => { receipts++; },
    }), CloseError);
    assert.equal(asked, kind !== "role" && kind !== "message");
    assert.equal(receipts, 0);
    assert.equal(w.bank.sent.length, kind === "index" ? 1 : 0);
  });
}

test("closing stops after a wrong-network wallet return and leaves the bank untouched", async () => {
  const w = world();
  let signs = 0;
  let receipts = 0;
  const port = createClosePort({ settings, now: venueTime, rpc: w.rpc, signTransaction: async tx => {
    signs++;
    tx.sign([w.member]);
    providers.wrongAt = 1;
    return tx;
  } });
  const draft = await port.build(w.position, w.snapshot);
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58(), { onSigned: () => { receipts++; } }), /different network/);
  assert.deepEqual([signs, receipts, w.bank.sent.length], [1, 0, 0]);
});

test("a close lookup checks the network before disclosing the signature and after the response", async () => {
  const w = world();
  const pending = { signature: "1".repeat(63) + "2", lastValidBlockHeight: 301, index: "8" };
  let lookups = 0;
  let substituted = false;
  // Exercise the polling reader used by this harness. The local bank's optional
  // confirm method would otherwise take precedence over getSignatureStatuses.
  const rpc: Rpc & { confirm: undefined } = {
    ...w.rpc, confirm: undefined,
    async getSignatureStatuses(keys) {
      lookups++;
      assert.deepEqual(keys, [pending.signature]);
      return [{ signature: substituted ? "other" : pending.signature, confirmationStatus: "confirmed", slot: 12, err: null }];
    },
  };
  const watch = () => watchPendingClose({ settings, rpc }, pending);
  providers.unavailable = true;
  await assert.rejects(watch(), /verify the network/);
  assert.equal(lookups, 0);
  providers.unavailable = false;
  providers.wrongAt = 2;
  await assert.rejects(watch(), /different network/);
  assert.equal(lookups, 1);
  providers.wrongAt = Infinity;
  substituted = true;
  await assert.rejects(watch(), /verify the signature/);
  substituted = false;
  assert.deepEqual(await watch(), { index: "8" });
  assert.equal(lookups, 3);
  assert.equal(w.bank.sent.length, 0);
});
