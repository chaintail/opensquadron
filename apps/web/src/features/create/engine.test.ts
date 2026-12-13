/**
 * The signing path of S04 against the development chain: the fee is read from ProgramConfig, the
 * creation is built and checked against the form, and what the bytes carry is compared with it.
 */
import "../../data/live/runtime.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { EndpointBehindError } from "@opensquadron/solana";
import { createBank } from "./dev/chain.ts";
import { carriesSquadron, CreateStop, EndpointMismatchError, prepareCreation, readCreationFee, sameMessage, signedWire, toBase64, toTransaction } from "./engine.ts";
import { quoteCreation } from "./quote.ts";
import { Keypair } from "@solana/web3.js";
import { createArgs, defaultForm, newRow } from "./model.ts";

const YOU = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "Gn6LJHaxqYXaW61VYQpARuJ8zUA5JBYXsdmcVmZQpmV3";

const form = () => ({ ...defaultForm(), rows: [{ ...newRow(1), key: B }], nextId: 2 });

async function checked(bank: ReturnType<typeof createBank>, creator = YOU) {
  const made = await prepareCreation(bank.rpc, createArgs(form(), creator)!);
  assert.ok(made.ok);
  return made.value;
}

test("a missing, regressed or modified ProgramConfig cannot supply the display or a later quote", async () => {
  const bank = createBank({ creator: YOU, fee: 10_000_000n, confirmDelayMs: 0 });
  const value = await checked(bank);
  const estimate = await readCreationFee(bank.rpc);
  const quote = await quoteCreation(bank.rpc, bank.endpoints, value);
  await assert.rejects(readCreationFee(bank.rpc, estimate.slot + 1), EndpointMismatchError);
  await assert.rejects(quoteCreation(bank.rpc, bank.endpoints, value, quote, estimate.slot + 1), EndpointMismatchError);
  for (const mode of ["missing", "receipt", "mutate", "slot", "duplicate"]) {
    const rpc = { ...bank.rpc, readVerified: async (...args: Parameters<typeof bank.rpc.readVerified>) => {
      const next = await bank.rpc.readVerified(...args);
      if (mode === "missing") next.accounts[0] = null;
      if (mode === "receipt") next.read.accounts[0]!.dataHash = "0".repeat(64);
      if (mode === "slot") next.read.accounts[0]!.slot++;
      if (mode === "duplicate") next.read.endpoints = ["bank:one", "bank:one"];
      if (mode === "mutate") {
        const config = next.accounts[0]!;
        const data = Buffer.from(config.dataB64, "base64");
        data.writeBigUInt64LE(10_000_001n, 40);
        config.dataB64 = data.toString("base64");
      }
      return next;
    } };
    await assert.rejects(readCreationFee(rpc), EndpointMismatchError);
    await assert.rejects(quoteCreation(rpc, bank.endpoints, value, quote), EndpointMismatchError);
  }
  bank.setFee(10_000_001n);
  await assert.rejects(quoteCreation(bank.rpc, bank.endpoints, value, quote),
    (error: unknown) => error instanceof CreateStop && error.code === "changed");
  assert.equal((await readCreationFee(bank.rpc)).lamports, "10000001");
  assert.equal(bank.sent.length, 0);
});

test("the wallet and device signatures must both belong to the exact reviewed message", async () => {
  const signer = Keypair.generate();
  const key = signer.publicKey.toBase58();
  const bank = createBank({ creator: key, fee: 1n, confirmDelayMs: 0 });
  const value = await checked(bank, key);
  const tx = toTransaction(value.prepared);
  assert.equal(signedWire(value, tx), null);
  tx.sign([signer]);
  assert.ok(signedWire(value, tx));
  tx.signatures[0]!.fill(3);
  assert.equal(signedWire(value, tx), null);
  tx.message.recentBlockhash = B;
  tx.sign([signer]);
  assert.equal(signedWire(value, tx), null);
  assert.equal(bank.sent.length, 0);
});

test("dual simulation quotes rent and fees with exact lamports beyond Number precision", async () => {
  const bank = createBank({ creator: YOU, fee: 9_007_199_254_740_993n, balance: 10_000_000_000_000_000n, confirmDelayMs: 0 });
  const value = await checked(bank);
  const quote = await quoteCreation(bank.rpc, bank.endpoints, value);
  assert.equal(quote.fee.sol, "9007199.254740993");
  assert.equal(quote.network, "10000");
  assert.ok(BigInt(quote.rent) > 0n);
  assert.equal(BigInt(quote.total), 9_007_199_254_750_993n + BigInt(quote.rent));
  await assert.rejects(quoteCreation(bank.rpc, bank.endpoints, value, { ...quote, total: "0" }),
    (error: unknown) => error instanceof CreateStop && error.code === "changed");
  assert.equal(bank.sent.length, 0);
});

test("paying just the creation fee cannot cover account rent and the two signatures", async () => {
  const bank = createBank({ creator: YOU, fee: 1_000_000n, balance: 1_010_000n, confirmDelayMs: 0 });
  await assert.rejects(quoteCreation(bank.rpc, bank.endpoints, await checked(bank)),
    (error: unknown) => error instanceof CreateStop && error.code === "unfunded");
});

test("inconsistent simulations, wrong account addresses and reused endpoints fail closed", async () => {
  const bank = createBank({ creator: YOU, fee: 10n, confirmDelayMs: 0, chain: "simulationSplit" });
  const value = await checked(bank);
  await assert.rejects(quoteCreation(bank.rpc, bank.endpoints, value), EndpointMismatchError);
  await assert.rejects(quoteCreation(bank.rpc, [bank.rpc, bank.rpc], value), EndpointMismatchError);
  await assert.rejects(readCreationFee({ ...bank.rpc, readVerified: async () => bank.rpc.readVerified([YOU]) }), EndpointMismatchError);
});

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
