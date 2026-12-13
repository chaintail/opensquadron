import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { outcome } from "./records.ts";
import type { ProofIndex } from "./records.ts";
import { extractSignatures } from "./extract.ts";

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
