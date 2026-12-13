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

