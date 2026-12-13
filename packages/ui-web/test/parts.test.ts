import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import {
  Range,
  snapToDetent,
  Tape,
  tapePercent,
} from "../src/index.ts";

test("tape: detent snapping, position, the native range under it", () => {
  assert.equal(snapToDetent(63, 5), 65);
  assert.equal(snapToDetent(62, 5), 60);
  assert.equal(snapToDetent(99, 5), 100);
  assert.equal(snapToDetent(-4, 5), 0);
  assert.equal(snapToDetent(-17, 5, -50, 50), -15);
  assert.equal(snapToDetent(41, 0), 41);
  assert.equal(tapePercent(-20, -50, 50), 30);
  assert.equal(tapePercent(120), 100);
  const out = html(h(Tape, { value: 50, onChange: () => undefined, label: "Hedge ratio", valueText: (r: number) => `${r}% hedged`, scale: ["0%", "100%"], testId: "t", inputTestId: "ti" }));
  assert.match(out, /class="os-tape" data-testid="t" data-value="50"/);
  assert.match(out, /os-tape__mk" style="left:50%"/);
  assert.match(out, /type="range"[^>]*aria-label="Hedge ratio" aria-valuetext="50% hedged" data-testid="ti"/);
  assert.match(out, /os-tape__scale/);
  assert.match(html(h(Range, { value: -20, onChange: () => undefined, min: -50, max: 50, step: 5, label: "SOL price move, percent", testId: "r" })), /class="os-range" type="range" min="-50" max="50" step="5"/);
});
