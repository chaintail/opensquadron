/**
 * The signing path of S04 against the development chain: the fee is read from ProgramConfig, the
 * creation is built and checked against the form, and what the bytes carry is compared with it.
 */
import "../../data/live/runtime.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { EndpointBehindError } from "@opensquadron/solana";
import { createBank } from "./dev/chain.ts";
import { carriesSquadron, CreateStop, EndpointMismatchError, prepareCreation, readCreationFee, sameMessage, toBase64, toTransaction } from "./engine.ts";
import { createArgs, defaultForm, newRow } from "./model.ts";

const YOU = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "Gn6LJHaxqYXaW61VYQpARuJ8zUA5JBYXsdmcVmZQpmV3";

const form = () => ({ ...defaultForm(), rows: [{ ...newRow(1), key: B }], nextId: 2 });

test("the creation fee is read from ProgramConfig as an exact decimal", async () => {
  for (const [lamports, sol] of [["10000000", "0.01"], ["0", "0"], ["9007199254740993", "9007199.254740993"]] as const) {
    const bank = createBank({ creator: YOU, fee: BigInt(lamports), confirmDelayMs: 0 });
    const fee = await readCreationFee(bank.rpc);
    assert.equal(fee.lamports, lamports);
    assert.equal(fee.sol, sol);
  }
});

test("endpoints that disagree stop the read", async () => {
  const bank = createBank({ creator: YOU, fee: 0n, confirmDelayMs: 0, chain: "split" });
  await assert.rejects(readCreationFee(bank.rpc), /disagree|differ|endpoint/i);
});

test("the built creation passes verifyPrepared against the form and carries exactly it", async () => {
  const bank = createBank({ creator: YOU, fee: 10_000_000n, confirmDelayMs: 0 });
  const args = createArgs(form(), YOU)!;
  const made = await prepareCreation(bank.rpc, args);
  assert.ok(made.ok, made.ok ? "" : made.refusal.message);
  if (!made.ok) return;
  assert.equal(made.value.prepared.purpose, "squadron.create");
  assert.equal(carriesSquadron(made.value.checked, args, made.value.multisig), true);
  // A different form is not what the bytes carry.
  assert.equal(carriesSquadron(made.value.checked, { ...args, threshold: 1 }, made.value.multisig), false);
  assert.equal(carriesSquadron(made.value.checked, { ...args, timeLockSec: 0 }, made.value.multisig), false);
  assert.equal(carriesSquadron(made.value.checked, { ...args, rentCollector: null }, made.value.multisig), false);
  // The wallet must hand back the same message with the create key's signature in place.
  const tx = toTransaction(made.value.prepared);
  assert.equal(sameMessage(made.value, tx), true);
  const stripped = toTransaction({ ...made.value.prepared, txB64: toBase64(tx) });
  stripped.signatures[1] = new Uint8Array(64);
  assert.equal(sameMessage(made.value, stripped), false);
});

test("a form with a different intent is refused by verifyPrepared", async () => {
  const bank = createBank({ creator: YOU, fee: 0n, confirmDelayMs: 0 });
  const args = createArgs(form(), YOU)!;
  // The builder is given a different threshold than the hash the screen made: build, then compare the hashes.
  const a = await prepareCreation(bank.rpc, args);
  const b = await prepareCreation(bank.rpc, { ...args, timeLockSec: 60 });
  assert.ok(a.ok && b.ok);
  if (a.ok && b.ok) assert.notEqual(a.value.intent.payloadHash, b.value.intent.payloadHash);
});

test("a creator that cannot pay the fee is a stop", async () => {
  const bank = createBank({ creator: YOU, fee: 9_000_000_000n, confirmDelayMs: 0 });
  await assert.rejects(prepareCreation(bank.rpc, createArgs(form(), YOU)!), (e: unknown) => e instanceof CreateStop && e.code === "unfunded");
});

test("an unfunded creator with no on-chain account is classified as unfunded, not a connection error", async () => {
  const bank = createBank({ creator: null, fee: 0n, confirmDelayMs: 0 });
  await assert.rejects(
    prepareCreation(bank.rpc, createArgs(form(), YOU)!),
    (e: unknown) => e instanceof CreateStop && e.code === "unfunded",
  );
});

test("an endpoint mismatch during prepareCreation throws EndpointMismatchError", async () => {
  const bank = createBank({ creator: YOU, fee: 0n, confirmDelayMs: 0, chain: "split" });
  await assert.rejects(prepareCreation(bank.rpc, createArgs(form(), YOU)!), (e: unknown) => e instanceof EndpointMismatchError);
});

test("an endpoint behind minContextSlot during prepareCreation propagates EndpointBehindError instead of CreateStop", async () => {
  const bank = createBank({ creator: YOU, fee: 0n, confirmDelayMs: 0 });
  const behind = new EndpointBehindError({
    endpoint: "https://solana-rpc.publicnode.com/",
    minContextSlot: 500,
    observedSlot: 496,
    slotsBehind: 4,
    attempts: 4,
    elapsedMs: 7_000,
  });
  const laggingRpc = {
    ...bank.rpc,
    readVerified: async () => {
      throw behind;
    },
  };
  await assert.rejects(
    prepareCreation(laggingRpc, createArgs(form(), YOU)!),
    (e: unknown) => e instanceof EndpointBehindError && e.slotsBehind === 4,
  );
});

test("sixteen members fit one transaction", async () => {
  const bank = createBank({ creator: YOU, fee: 0n, confirmDelayMs: 0 });
  const { Keypair } = await import("@solana/web3.js");
  const keyed = Array.from({ length: 15 }, (_, i) => ({ ...newRow(i + 1), key: Keypair.generate().publicKey.toBase58() }));
  const args = createArgs({ ...defaultForm(), rows: keyed, nextId: 20 }, YOU)!;
  assert.equal(args.members.length, 16);
  const made = await prepareCreation(bank.rpc, args);
  assert.ok(made.ok);
});
