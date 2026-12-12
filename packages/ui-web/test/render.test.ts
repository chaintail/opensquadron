import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import {
  AckGate,
  AllocationBar,
  Button,
  CountdownChip,
  FlightStrip,
  Formation,
  Gauge,
  HoldFace,
  HoldToConfirm,
  KeeperTags,
  KeyText,
  MoneyDisplay,
  NothingToSign,
  SettlementChip,
  Sheet,
  SheetSurface,
  SourceChip,
  readingAge,
  Sparkline,
  Table,
  Tag,
  TAGS,
  ExplainCard,
} from "../src/index.ts";
import { Kit } from "../kit/Kit.ts";

const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/ /g, " ");

test("tag texts are exactly the spec's", () => {
  assert.deepEqual(
    Object.values(TAGS).map((t) => t.text),
    ["On-chain", "Policy", "Simulated as vault", "Not simulated", "Contradicted", "Request simulated", "Fill by keeper", "Execute check passed", "Execute check failed", "Experimental", "Stale", "Agent"],
  );
  assert.match(html(h(Tag, { id: "contradicted" })), /os-tag--stop/);
  const keeper = html(h(KeeperTags));
  assert.ok(keeper.indexOf("Request simulated") < keeper.indexOf("Fill by keeper"));
  assert.doesNotMatch(text(keeper), /[·•]/, "no separator dots");
});

test("hold button: visible verb, accessible object, no tap action", () => {
  const out = html(h(HoldToConfirm, { verb: "approve", object: "proposal 3", onConfirm: () => assert.fail("never on render"), testId: "s11-hold" }));
  assert.match(out, /aria-label="Hold to approve proposal 3"/);
  assert.match(out, /data-testid="s11-hold"/);
  assert.equal(text(out), "Hold to approve");
  assert.match(html(h(HoldFace, { verb: "approve", object: "proposal 3", phase: "done" })), /Opening wallet/);
  assert.match(html(h(HoldFace, { verb: "approve", object: "proposal 3", phase: "holding", progress: 0.5 })), /--os-p:0\.5[\s\S]*Keep holding/);
});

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

test("chips: source age, old after the limit, countdown, settlement", () => {
  const now = 1_000_000;
  assert.equal(text(html(h(SourceChip, { reading: { source: "pyth", observedAt: now - 4000, stale: false }, now, freshMs: 60000 }))), "Pyth 4 s");
  const old = html(h(SourceChip, { reading: { source: "pyth", observedAt: now - 120000, stale: false }, now, freshMs: 60000 }));
  assert.equal(text(old), "Pyth 2 min old");
  assert.match(old, /os-src--old/);
  assert.equal(text(html(h(CountdownChip, { executableAt: now + 42000, now }))), "Unlocks in 0:42");
  assert.equal(text(html(h(CountdownChip, { executableAt: now, now }))), "Ready to execute");
  const words = (["pending", "filled", "refundPending", "refunded", "failed"] as const).map((state) => text(html(h(SettlementChip, { settlement: { state } }))));
  assert.deepEqual(words, ["Waiting for keeper", "Filled", "Refund pending", "Refunded", "Failed"]);
  assert.match(html(h(SettlementChip, { settlement: { state: "filled" } })), /os-tag--pass/);
  assert.doesNotMatch(html(h(SettlementChip, { settlement: { state: "refunded" } })), /os-tag--pass/);
});

test("flight strip: edge by state, at most three checks, units kept", () => {
  const out = html(
    h(FlightStrip, {
      state: "flagged",
      index: "#4",
      kind: "Swap",
      vault: "Vault 0",
      agent: "Navigator",
      age: "12 min",
      title: "Swap 250 SOL for at least 46,180 USDC",
      checks: ["a", "b", "c", "d"].map((k) => h("span", { key: k, className: "chk" }, k)),
      end: h(Formation, { voters: 2, threshold: 2, approved: 0, rejected: 0, yourTurn: true }),
      testId: "s09-strip-4",
    }),
  );
  assert.match(out, /os-strip--flagged/);
  assert.equal((out.match(/class="chk"/g) ?? []).length, 3);
  assert.match(out, /46,180 USDC/);
  assert.match(out, /aria-label="0 of 2 approvals"/);
  assert.doesNotMatch(text(out), /[·•]/);
});

test("formation draws one pip per voter, accent once signed, no gate line", () => {
  const out = html(h(Formation, { voters: 3, threshold: 2, approved: 2, rejected: 0 }));
  assert.equal((out.match(/class="os-pip /g) ?? []).length, 3);
  assert.equal((out.match(/os-pip--approved/g) ?? []).length, 2);
  assert.match(out, /os-form is-met/);
  assert.doesNotMatch(out, /os-form__gate/);
  assert.match(text(out), /2 of 2/);
});

test("money, keys, sparkline, bars, table, sheet, explain", () => {
  assert.equal(text(html(h(MoneyDisplay, { value: "319.534", rounding: "halfEven" }))), "$319.53");
  const key = html(h(KeyText, { value: "5Fq2tHnXkJ8wQyZr3vB7mLp4sD9cE6aN1uGhWd8K" }));
  assert.match(key, /5Fq2…Wd8K/);
  assert.match(key, /aria-label="Copy"/);
  assert.match(html(h(Sparkline, { values: ["1", "2"], label: "SOL price" })), /role="img" aria-label="SOL price"/);
  const bar = html(h(AllocationBar, { label: "Holdings", segments: [{ key: "a", label: "USDC", value: "3" }, { key: "b", label: "SOL", value: "1" }] }));
  assert.match(bar, /flex:75 1 0/);
  assert.match(bar, /flex:25 1 0/);
  assert.match(html(h(Gauge, { value: "64", before: "41", label: "Margin" })), /os-gauge__diff is-up/);
  const t = html(h(Table, { rows: [{ a: "x" }], rowKey: (r: { a: string }) => r.a, columns: [{ key: "a", head: "Venue", cell: (r: { a: string }) => r.a }] } as never));
  assert.match(t, /<th scope="col">Venue<\/th>/);
  assert.match(html(h(Sheet, { open: false, onClose: () => undefined, label: "Sign proposal 3", title: "Approve", meta: "#3" })), /<dialog class="os-sheet" aria-label="Sign proposal 3"/);
  assert.match(html(h(SheetSurface, { inline: true, heading: "Short 6.0 SOL" })), /Short 6\.0 SOL/);
  assert.match(html(h(ExplainCard, { title: "Time lock" }, "Waits 1 min.")), /Time lock/);
  assert.match(html(h(Button, { tone: "primary", testId: "b" }, "Approve")), /os-btn--primary/);
});

test("the kit page renders every section on the server", () => {
  const out = html(h(Kit));
  for (let i = 1; i <= 11; i++) assert.match(out, new RegExp(`data-testid="kit-${String(i).padStart(2, "0")}"`));
  assert.doesNotMatch(text(out).toLowerCase(), /\b(demo|mock|sample|placeholder|unverified)\b/);
  assert.doesNotMatch(text(out), /[·•]/);
});

test("source chip uses both clocks, including the exact age limit and stale flags", () => {
  const now = 2_000_000;
  for (const [source, freshMs] of [["pyth", 60_000], ["coingecko", 120_000], ["cmc", 120_000]] as const) {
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
