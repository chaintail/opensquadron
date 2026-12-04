import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { qrMatrix } from "./qr.ts";

interface Vector {
  name: string;
  text: string;
  mask: number;
  rows: string[];
}
const vectors = JSON.parse(readFileSync(new URL("./qr.vectors.json", import.meta.url), "utf8")) as Vector[];
const rows = (m: boolean[][]) => m.map((r) => r.map((x) => (x ? "1" : "0")).join(""));

for (const v of vectors) {
  test(`qr matrix equals the independent encoder: ${v.name}`, () => {
    assert.deepEqual(rows(qrMatrix(v.text, v.mask)), v.rows);
  });
}

test("a Solana address fits version 4 with all three finder patterns", () => {
  const m = qrMatrix("B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL");
  assert.equal(m.length, 33);
  for (const [r, c] of [[0, 0], [0, 26], [26, 0]] as const) {
    assert.equal(m[r]?.[c], true);
    assert.equal(m[r + 3]?.[c + 3], true);
    assert.equal(m[r + 1]?.[c + 1], false);
  }
});

test("text past version 6 is refused", () => {
  assert.throws(() => qrMatrix("x".repeat(200)), RangeError);
});
