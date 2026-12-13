import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { hasValidOutcomeSignatures, outcomeBytes, readOutcomeTransaction } from "./outcome-wire.ts";

// Independently encoded with @solana/kit 8.6.0 getCompiledTransactionMessageCodec
// and getTransactionCodec. Synthetic 2-signer execute with a ComputeBudget no-op,
// fee 2^53+1, all four configuration entries, two instruction headers and no ALTs.
const kit = Buffer.from("gQIBBB8AAACFuwTwhQ1hJY3oJsY6xs046CQygpa3gbz5sYsBkhKJEAIHfmEWB0RKOQK4eWqyfpXT6xRU8QwUMgQq1Fc8Rf9lMfuzzYhLmPN58Ez7YmfD5WKjvVU3BrvAuoD1wK5HSyEM4zCxKR9OQlcAklMe92YGcUib67VKqRQxZ6r61xuoz83i6HkwIWcmEboxeE321TPsgsv1S1sXYRpHJA7gzKN2ZbJAdckgIL6420TVxP1aLUqW4sADRiLD8xI9Hpw5r5TCTgaBxM5H4iNouLFVXsiHrwku/H77tmyj9S+/aNSsnLeoAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAABAAAAAAAgAOCTBAAAkNADAAABAAYABQAFBAgAAgEAAAADAgQBwgihV5mkGasgHtCzHvqg5pdt1ANUcqMNOtgX4ajuBdeqoThb66RCbI/kjWb+3yxUD0aYZFm2+1nXEPLgaTLuMdiYbDqm3LIGDHlo0D7tnP6RtKNmOE7t+HaNdUj2N8jEqs9s0tLGdPO/n78ezVioi96RvixPVl+gaJAbsYpcQ4LWgrT5yjhrBg==", "base64");
const configStart = 42 + 7 * 32;
const firstInstruction = configStart + 20;
const payload = firstInstruction + 8;

test("exact signed Kit v1 receipt preserves the config, headers, split payload and signature order", () => {
  const input = Uint8Array.from(kit);
  const tx = readOutcomeTransaction(input);
  const message = tx.message;
  assert.equal(message.version, 1);
  assert.equal(message.priorityFee, 9007199254740993n);
  assert.equal(message.computeUnitLimit, 300_000);
  assert.equal(message.loadedAccountsDataSizeLimit, 64_000_000);
  assert.equal(message.heapSize, 65536);
  assert.deepEqual(message.lookups, []);
  assert.deepEqual(message.header, { numRequiredSignatures: 2, numReadonlySignedAccounts: 1, numReadonlyUnsignedAccounts: 4 });
  assert.equal(message.staticKeys[5], SQUADS_PROGRAM_ID);
  assert.deepEqual(message.instructions[1]?.accountIndexes, [3, 2, 4, 1]);
  assert.equal(message.instructions[1]?.programIdIndex, 5);
  assert.equal(tx.signatures.length, 2);
  assert.equal(hasValidOutcomeSignatures(tx), true);
  assert(Buffer.from(tx.messageBytes).equals(kit.subarray(0, -128)));
  assert(kit.equals(input));
  assert.equal(createHash("sha256").update(input).digest("hex"), "2d9a2c23aef52d4ee4fb28fdd4397c838629dd95604fef58f660ddca111a24d4");
});

test("even the next lamport and the second signature are bound to the original message", () => {
  for (const fee of [0n, 9007199254740992n, 18446744073709551615n]) {
    const altered = Buffer.from(kit);
    altered.writeBigUInt64LE(fee, configStart);
    const tx = readOutcomeTransaction(altered);
    assert.equal(tx.message.version, 1);
    assert.equal(tx.message.priorityFee, fee);
    assert.equal(hasValidOutcomeSignatures(tx), false);
  }
  for (const position of [8, payload + 1, kit.length - 128, kit.length - 1]) {
    const altered = Buffer.from(kit);
    altered[position] = altered[position]! ^ 1;
    assert.equal(hasValidOutcomeSignatures(readOutcomeTransaction(altered)), false);
  }
});

test("v1 refuses impossible headers, duplicate addresses, future mask bits, partial fees and invalid instructions", () => {
  for (const [offset, value] of [
    [0, 0x82], [1, 0], [1, 13], [2, 2], [3, 6], [40, 65], [41, 65], [41, 1],
    [4, 0b11101], [4, 0b11110], [4, 0xff], [7, 0x80],
    [firstInstruction, 0], [firstInstruction, 7], [firstInstruction + 4, 7],
    [firstInstruction + 3, 255], [firstInstruction + 5, 255], [payload + 5, 7],
  ] as const) {
    const b = Buffer.from(kit);
    b[offset] = value;
    assert.throws(() => readOutcomeTransaction(b), "offset " + offset);
  }
  const duplicate = Buffer.from(kit);
  duplicate.copy(duplicate, 74, 42, 74);
  assert.throws(() => readOutcomeTransaction(duplicate));
  for (const heap of [0, 31 * 1024, 32769, 257 * 1024]) {
    const b = Buffer.from(kit);
    b.writeUInt32LE(heap, configStart + 16);
    assert.throws(() => readOutcomeTransaction(b));
  }
});

test("v1 refuses every truncation, extra bytes, noncanonical base64 and oversized envelopes", () => {
  const b64 = kit.toString("base64");
  assert(kit.equals(outcomeBytes(b64)));
  for (const value of ["", b64 + "=", b64.slice(0, -1), b64 + " ", b64 + "?", "A".repeat(9000)]) {
    assert.throws(() => outcomeBytes(value));
  }
  for (let n = 0; n < kit.length; n++) assert.throws(() => readOutcomeTransaction(kit.subarray(0, n)));
  assert.throws(() => readOutcomeTransaction(Buffer.concat([kit, Buffer.of(0)])));
  for (const [prefix, limit] of [[1, 1232], [0x81, 4096]] as const) {
    const bytes = Buffer.alloc(limit + 1, prefix);
    assert.equal(outcomeBytes(bytes.subarray(0, limit).toString("base64")).length, limit);
    assert.throws(() => outcomeBytes(bytes.toString("base64")));
    assert.throws(() => readOutcomeTransaction(bytes));
  }
});

test("legacy and v0 still pass through the original canonical parser", () => {
  const payer = Keypair.fromSeed(createHash("sha256").update("offline-only packet check").digest());
  const tx = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: payer.publicKey.toBase58(), instructions: [] });
  for (const m of [tx.compileToLegacyMessage(), tx.compileToV0Message()]) {
    const local = new VersionedTransaction(m);
    local.sign([payer]);
    const packet = local.serialize();
    const receipt = readOutcomeTransaction(packet);
    assert.equal(receipt.message.version, m.version);
    assert.equal(hasValidOutcomeSignatures(receipt), true);
    assert.throws(() => readOutcomeTransaction(Buffer.concat([packet, Buffer.of(0)])));
  }
});
