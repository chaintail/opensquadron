import assert from "node:assert/strict";
import { test } from "node:test";
import { readPasted } from "./parse.ts";
import { toBase58, toBase64, transferBytes, transferMessage } from "./check/transfer.ts";

const VAULT = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const opts = { vault: VAULT, to: TO, lamports: 1_500_000_000n };

test("nothing pasted, and whitespace only, read as empty", () => {
  assert.equal(readPasted("").kind, "empty");
  assert.equal(readPasted(" \n\t ").kind, "empty");
});

test("a base58 transaction is read, wherever the line breaks fall", () => {
  const bytes = transferBytes(opts);
  const text = toBase58(bytes);
  const r = readPasted(`${text.slice(0, 40)}\n  ${text.slice(40)}\n`);
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.equal(r.format, "base58");
  assert.equal(r.bytes.length, bytes.length);
  assert.equal(r.message.version, 0);
});

test("a base64 transaction is read, legacy and v0", () => {
  for (const version of ["legacy", "v0"] as const) {
    const bytes = transferBytes({ ...opts, version });
    const r = readPasted(toBase64(bytes));
    assert.equal(r.kind, "ok", version);
    if (r.kind === "ok") assert.equal(r.format, "base64");
  }
});

test("a bare message is read as well as a transaction", () => {
  const message = transferMessage({ ...opts, version: "legacy" });
  const r = readPasted(toBase58(message.serialize()));
  assert.equal(r.kind, "ok");
});

test("text that is not a transaction is bad, not a crash", () => {
  for (const text of ["hello world", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "AAAA", "0OIl", toBase58(Uint8Array.from([1, 2, 3, 4, 5]))]) {
    assert.equal(readPasted(text).kind, "bad", text);
  }
});

test("a truncated transaction is bad", () => {
  const bytes = transferBytes(opts);
  assert.equal(readPasted(toBase58(bytes.slice(0, bytes.length - 3))).kind, "bad");
  assert.equal(readPasted(toBase58(Uint8Array.from([...bytes, 0]))).kind, "bad");
});

test("bounded decoding rejects overlong, ambiguous padding and malformed vectors", () => {
  const raw = transferBytes(opts);
  assert.deepEqual(readPasted("1".repeat(4097)), { kind: "bad", reason: "large" });
  assert.equal(readPasted(toBase58(Uint8Array.from([0x81, 0, ...raw.slice(1)]))).kind, "bad");
  assert.equal(readPasted(toBase58(Uint8Array.from([0xff, 0xff, 0xff, ...raw]))).kind, "bad");
  assert.equal(readPasted(toBase64(raw) + "=").kind, "bad");
  const text = toBase58(raw);
  assert.equal(readPasted(text.slice(0, 5) + "\u200B" + text.slice(5)).kind, "bad");
  const message = transferMessage(opts).serialize();
  message[2] = message[1]!;
  assert.equal(readPasted(toBase58(message)).kind, "bad");
});

test("signed envelopes are identified and bare messages remain distinguishable", async () => {
  const { readWire, readTransactionFile } = await import("./parse.ts");
  const raw = transferBytes(opts);
  raw[1] = 1;
  assert.equal(readWire(raw)?.signatures, 1);
  assert.equal(readWire(raw)?.envelope, "transaction");
  assert.equal(readWire(transferMessage(opts).serialize())?.envelope, "message");
  assert.equal(await readTransactionFile(new Blob([Uint8Array.from(raw)])), toBase64(raw));
  assert.equal(await readTransactionFile(new Blob([toBase58(raw)])), toBase58(raw));
  await assert.rejects(readTransactionFile(new Blob(["x".repeat(4097)])), /too large/);
});
