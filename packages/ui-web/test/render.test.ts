import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import {
  AckGate,
  NothingToSign,
  SourceChip,
  readingAge,
} from "../src/index.ts";

const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/ /g, " ");

test("acknowledgement gate: disabled hold reading anyway until checked", () => {
  const out = html(h(AckGate, { verb: "approve", object: "proposal 4", onConfirm: () => undefined }));
  assert.match(out, /I read the warning above/);
  assert.match(out, /<button[^>]*disabled=""[^>]*aria-label="Hold to approve proposal 4"/);
  assert.match(text(out), /Hold to approve anyway/);
  const read = html(h(AckGate, { verb: "approve", object: "proposal 4", onConfirm: () => undefined, defaultChecked: true }));
  assert.doesNotMatch(read, /<button[^>]*disabled=""/);
  assert.equal(text(html(h(NothingToSign, { reason: "endpoints" }))), "Endpoints disagree. Nothing to sign.");
  assert.equal(text(html(h(NothingToSign, { reason: "executeCheck" }))), "Execute check failed. Nothing to sign.");
});

test("source chip uses both clocks, including the exact age limit and stale flags", () => {
  const now = 2_000_000;
  for (const [source, freshMs] of [["pyth", 60_000], ["dexscreener", 120_000], ["cmc", 120_000]] as const) {
    const render = (observedAt: number, sourceAt: number, stale = false) =>
      html(h(SourceChip, { reading: { source, observedAt, sourceAt, stale }, now, freshMs }));
    const boundary = now - freshMs;
    assert.doesNotMatch(render(boundary, now), /os-src--old/);
    assert.doesNotMatch(render(now, boundary), /os-src--old/);
    assert.match(render(boundary - 1, now), /os-src--old/);
    assert.match(render(now, boundary - 1), /os-src--old/);
    assert.match(render(now, now, true), /os-src--old/);
    assert.match(text(render(now - 4000, now - 1000)), /4 s$/);
    assert.match(text(render(now - 1000, now - 4000)), /4 s$/);
    const future = render(now + 1, now);
    assert.match(future, /os-src--old/);
    assert.match(text(future), /time invalid$/);
    assert.match(text(render(now, now + 1)), /time invalid$/);
  }
  for (const observedAt of [0, -1, Number.NaN, Infinity]) {
    assert.equal(readingAge({ observedAt, stale: false }, now, 60_000).invalid, true);
  }
});
