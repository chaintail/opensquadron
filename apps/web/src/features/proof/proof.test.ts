import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { outcome } from "./records.ts";
import type { ProofIndex } from "./records.ts";
import { base58Length, extractSignatures, loadFrom, groupTitle, humanize, isSignature, proofSquadron, readProofFiles, stemOf } from "./extract.ts";

const here = new URL("./fixture/", import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, here), "utf8"));
const SIG = "2qNbwNS5Rtau1cCN2exyRJ7Q9SM3noCtpQF4Tgqu6eeJ5R73T964GgAQYpkp4YpwfyMXJNAZUuGMt4mbrTQJMrb9";
const KEY = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";

test("base58 length counts bytes, leading ones included", () => {
  assert.equal(base58Length("1"), 1);
  assert.equal(base58Length("11"), 2);
  assert.equal(base58Length(KEY), 32);
  assert.equal(base58Length(SIG), 64);
  assert.equal(base58Length("0OIl"), -1);
  assert.equal(isSignature(SIG), true);
  assert.equal(isSignature(KEY), false);
  assert.equal(isSignature(42), false);
});

test("labels read as words", () => {
  assert.equal(humanize("createSig"), "Create");
  assert.equal(humanize("fillSignature"), "Fill");
  assert.equal(humanize("approve_sig"), "Approve");
  assert.equal(humanize("signature"), "Signature");
  assert.equal(groupTitle("anything-else"), "Proposal preview");
  assert.equal(groupTitle("signatures"), "Rehearsal preview");
  assert.equal(stemOf("../../proof/cut1/demo.json"), "demo");
});

test("every signature record in every shape of file is listed, in file order", () => {
  const list = extractSignatures(fixture("signatures.json"), "signatures.json");
  assert.deepEqual(
    list.map((s) => s.label),
    ["Create", "Approval 1", "Approval 2", "Execute", "Fill"],
  );
  assert.equal(list[0]?.signature, SIG);
  assert.equal(list[0]?.signer, KEY);
  assert.equal((list[4]?.signature.length ?? 0) > 80, true);
});

test("a step list names each record and a refused one keeps its error", () => {
  const list = extractSignatures(fixture("demo.json"), "demo.json");
  assert.equal(list.length, 7);
  assert.deepEqual(list.map((s) => s.label).slice(0, 4), ["Create hedge proposal", "Approve 1", "Approve 2", "Execute before the time lock"]);
  const refused = list.find((s) => s.expectedError !== null);
  assert.equal(refused?.expectedErrorName, "TimeLockNotReleased");
  assert.equal(list.filter((s) => s.expectedError === null).length, 6);
  assert.equal(list[0]?.venue, "jupiter");
});

test("the page lists every signature the local fixture files hold, and no other", () => {
  const names = readdirSync(here).filter((n) => n.endsWith(".json")).sort();
  const docs = Object.fromEntries(names.map((n) => [`./fixture/${n}`, fixture(n)]));
  const files = readProofFiles(docs);
  const listed = files.flatMap((f) => f.signatures.map((s) => s.signature));
  const inFiles = names.flatMap((n) => [...JSON.stringify(fixture(n)).matchAll(/"([1-9A-HJ-NP-Za-km-z]{80,90})"/g)].map((m) => m[1]));
  assert.deepEqual([...listed].sort(), [...inFiles].sort());
  assert.deepEqual(files.map((f) => f.stem), ["demo", "signatures"]);
});

test("no file, no entries; text that only looks like a signature is not one", async () => {
  assert.deepEqual(await loadFrom({}), []);
  assert.deepEqual(extractSignatures({ note: SIG, steps: [], signature: "short" }, "x.json"), []);
  assert.deepEqual(extractSignatures(null, "x.json"), []);
  assert.deepEqual(extractSignatures([1, "a", { sig: 5 }], "x.json"), []);
  const loaded = await loadFrom({ "../proof/cut1/demo.json": async () => ({ signature: SIG, programId: KEY, signer: KEY, expectedError: null }) });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.signatures[0]?.label, "Transaction");
});

test("a file that names its squadron offers it, object or plain address", () => {
  const files = readProofFiles({ "a/live.json": { squadron: { multisig: KEY }, signature: SIG }, "a/signatures.json": { squadron: "not an address", signature: SIG } });
  assert.equal(files[0]?.squadron, KEY);
  assert.equal(files[1]?.squadron, undefined);
  assert.equal(proofSquadron(files), KEY);
  assert.equal(proofSquadron([]), undefined);
});

test("an unrecorded outcome cannot look like a success", () => {
  const [missing] = extractSignatures({ signature: SIG }, "unclassified.json");
  assert.equal(outcome(missing?.expectedError), null);
  const records = extractSignatures(fixture("demo.json"), "demo.json");
  assert.deepEqual(records.map((s) => outcome(s.expectedError)), [true, true, true, false, true, true, true]);
});

test("the archived signatures pass the offline verifier and regenerate the exact browser index", () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("./tests/index.check.mjs", import.meta.url))]);
  const path = "proof/cut1/signatures.json";
  const source = JSON.parse(readFileSync(new URL("../../../../../" + path, import.meta.url), "utf8"));
  const index = JSON.parse(readFileSync(new URL("./published.json", import.meta.url), "utf8")) as ProofIndex;
  assert.deepEqual(Object.keys(index), ["rehearsal", "groups"]);
  assert.deepEqual(index.rehearsal, {
    source: path,
    run: source.journals[0].runIndex,
    collectedAt: source.collectedAt,
    venue: "Jupiter Perps",
  });
  const published = index.groups.flatMap((group) => {
    assert.deepEqual(Object.keys(group), ["id", "title", "receipts"]);
    return group.receipts;
  });
  const extracted = extractSignatures(source, path);
  assert.ok(extracted.length > 0);
  assert.deepEqual(published.map((r) => r.signature), extracted.map((s) => s.signature));
  assert.equal(new Set(published.map((r) => r.signature)).size, published.length);
  for (const [i, receipt] of published.entries()) {
    assert.deepEqual(Object.keys(receipt), ["label", "signature", "slot", "succeeded"]);
    assert.equal(receipt.succeeded, outcome(extracted[i]?.expectedError));
  }
});
