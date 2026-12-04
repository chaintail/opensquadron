import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MAX_BYTES, qrMatrix, versionFor } from "./qr.ts";

const hash = (m: boolean[][]) => createHash("sha256").update(m.map((r) => r.map((c) => (c ? "1" : "0")).join("")).join("")).digest("hex");

// Reference: Python `qrcode` with the byte mode forced, error correction M, no border, the mask named.
const VECTORS: { text: string; mask: number; size: number; sha: string }[] = [
  { text: "HELLO", mask: 0, size: 21, sha: "26af6f00ea417ee57ac6e345307b4deb10c0e71916f1749ce8eab417e7b70d7f" },
  { text: "https://opensquadron.example/s/4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ", mask: 3, size: 37, sha: "955971b924d4e89cac3f5b45dd8ba503a86549d1b0279116b1a811ff99397b08" },
  { text: "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ", mask: 5, size: 33, sha: "f563c33bf33cfba537380acf4804c96baa74467064e6b6e8a1cbac3a79636d55" },
  { text: "x".repeat(150), mask: 7, size: 49, sha: "77f7c79b026673762db0403a306566315586ac93de824622ee6da434d5889412" },
];

for (const v of VECTORS) {
  test(`matrix of ${v.text.length} bytes under mask ${v.mask} equals the reference`, () => {
    const m = qrMatrix(v.text, { mask: v.mask });
    assert.equal(m.length, v.size);
    assert.equal(hash(m), v.sha);
  });
}

test("size grows with the text and the limit is refused", () => {
  assert.equal(versionFor(5), 1);
  assert.equal(versionFor(MAX_BYTES), 10);
  assert.equal(versionFor(MAX_BYTES + 1), null);
  assert.throws(() => qrMatrix("x".repeat(MAX_BYTES + 1)));
});

test("finder patterns sit in three corners", () => {
  const m = qrMatrix("HELLO");
  for (const [r, c] of [[0, 0], [0, m.length - 7], [m.length - 7, 0]] as const) {
    assert.equal(m[r]![c], true);
    assert.equal(m[r + 3]![c + 3], true);
    assert.equal(m[r + 1]![c + 1], false);
  }
});
