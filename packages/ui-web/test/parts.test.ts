import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import {
  CheckChip,
  DetailColumn,
  Dock,
  DockRow,
  DOTS_CYCLE_MS,
  dotsEpoch,
  FlightStrip,
  Glyph,
  GLYPH_NAMES,
  HoldFace,
  HoldToConfirm,
  KeyLine,
  kitCss,
  KvRows,
  Range,
  ResultHead,
  SendingDots,
  SignatureRow,
  Skeleton,
  SkeletonArea,
  snapToDetent,
  StatusBlock,
  Step,
  Steps,
  Table,
  Tape,
  tapePercent,
  Toast,
  VenueCard,
  VenueCards,
  Button,
} from "../src/index.ts";
import { PENDING_ROLES, v } from "../src/roles.ts";
import { Parts } from "../kit/Parts.ts";

const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/ /g, " ");
const KEY = "5Fq2tHnXkJ8wQyZr3vB7mLp4sD9cE6aN1uGhWd8K";

test("key-value rows: label, value on the trailing edge, pairs or objects", () => {
  const out = html(h(KvRows, { rows: [["Amount", "1.0000 SOL"], { label: "Liquidation price", value: "—", faint: true, testId: "liq" }], testId: "kv" }));
  assert.match(out, /<dl class="os-kv os-t-body" data-testid="kv"><dt>Amount<\/dt><dd>1\.0000 SOL<\/dd>/);
  assert.match(out, /<dd class="os-faint" data-testid="liq">—<\/dd>/);
  assert.match(kitCss, /\.os-kv dd\{[^}]*white-space:nowrap/, "a value and its unit never break apart");
});

test("status block: plain by default, stop tone, a lead before the words", () => {
  const plain = html(h(StatusBlock, { glyph: "phone", testId: "st" }, "Confirm in Seed Vault"));
  assert.match(plain, /class="os-block os-block--plain" role="status" data-testid="st"/);
  assert.equal(text(plain), "Confirm in Seed Vault");
  const stop = html(h(StatusBlock, { glyph: "x", tone: "stop", wrap: true }, "The wallet closed before signing."));
  assert.match(stop, /class="os-block os-block--wrap"/);
  const sending = html(h(StatusBlock, { lead: h(SendingDots) }, "Sending"));
  assert.ok(sending.indexOf("os-dots") < sending.indexOf("Sending"));
});

test("result head: check on pass, cross on stop, the word in the figure role", () => {
  const pass = html(h(ResultHead, { tone: "pass", word: "Approved", testId: "r" }));
  assert.match(pass, /class="os-res" data-testid="r" data-tone="pass"/);
  assert.match(pass, /os-t-figure">Approved</);
  assert.match(html(h(ResultHead, { tone: "stop", word: "Not sent" })), /os-res os-res--stop/);
});

test("signature row: short signature, Copy and Explorer, slots for test ids", () => {
  const sig = "3vRk8qZt7LmNw2XpYc5HdJ9sBfE4aGu6TzQo1KrVnMxW8yPeCbL2sDhF7jA3gUiN5tR9wXqZm4kE6vBy";
  const out = html(h(SignatureRow, { signature: sig, explorer: "https://explorer.solana.com/tx/x", testId: "s", copyTestId: "s11-copy", explorerTestId: "s11-explorer" }));
  assert.match(out, /3vRk…6vBy/);
  assert.match(out, /aria-label="Copy signature" data-testid="s11-copy"/);
  assert.match(out, /href="https:\/\/explorer\.solana\.com\/tx\/x" target="_blank" rel="noreferrer" data-testid="s11-explorer"/);
  assert.equal(text(out), "3vRk…6vByCopyExplorer");
});

test("key line: who signs, with the device glyph, no separator dots", () => {
  const out = html(h(KeyLine, { wallet: "Solflare", keyText: KEY, device: "phone", testId: "s11-key" }));
  assert.equal(text(out), "Signs with Solflare, key 5Fq2…Wd8K");
  assert.match(out, /data-testid="s11-key"/);
  assert.doesNotMatch(text(out), /[·•]/);
});

test("steps: a mark per state, the current step marked for assistive technology", () => {
  const out = html(
    h(Steps, { label: "Settlement", testId: "steps" }, h(Step, { state: "done", word: "Request sent", end: "14:02" }), h(Step, { state: "now", word: "Waiting for keeper", end: "expires in 0:44" }), h(Step, { state: "stop", word: "Failed", detail: "Collateral back in Vault 0" })),
  );
  assert.match(out, /role="list" aria-label="Settlement"/);
  assert.equal((out.match(/role="listitem"/g) ?? []).length, 3);
  assert.match(out, /os-step--now" role="listitem" data-state="now" aria-current="step"/);
  assert.match(out, /os-step__detail">Collateral back in Vault 0/);
  assert.match(out, /os-step--now"[^>]*><span class="os-step__mark" aria-hidden="true"><svg class="os-loader"/, "the running step flies Topaz's darts");
});

test("sending: Topaz's loader, every one on the same shared clock", () => {
  assert.equal(DOTS_CYCLE_MS, 1240, "two dart flights (splash.dartFlyMs 620)");
  assert.equal(dotsEpoch(12_345), -(12_345 % 1240));
  assert.equal(dotsEpoch(1_240), 0);
  // A loader created at c runs its animation T - c - epoch(c) ms at wall time T: the same phase for every c.
  const phase = (T: number, c: number) => (((T - c - dotsEpoch(c)) % 1240) + 1240) % 1240;
  const T = 51_777;
  for (const c of [50_000, 50_130, 51_001, 51_776]) assert.equal(phase(T, c), T % 1240);
  const out = html(h(SendingDots));
  assert.match(out, /class="os-loader os-dots"/);
  assert.equal((out.match(/<path /g) ?? []).length, 4, "the four darts of the mark");
  assert.match(kitCss, /@media \(prefers-reduced-motion:reduce\)\{[^@]*\.os-loader path\{animation:none;opacity:1\}/, "still under reduced motion");
});

test("holds: pass and outline stop faces, existing faces unchanged", () => {
  assert.match(html(h(HoldFace, { verb: "execute", object: "proposal 3", tone: "pass" })), /class="os-btn os-btn--wide os-hold os-hold--pass"/);
  const cancel = html(h(HoldToConfirm, { verb: "cancel", object: "proposal 3", tone: "outlineStop", onConfirm: () => assert.fail("never on render") }));
  assert.match(cancel, /os-hold--outline-stop/);
  assert.equal(text(cancel), "Hold to cancel");
  assert.match(html(h(HoldFace, { verb: "reject", object: "proposal 3", danger: true })), /class="os-btn os-btn--wide os-hold os-hold--danger"/);
  assert.match(html(h(HoldFace, { verb: "approve", object: "proposal 3", phase: "done" })), /class="os-btn os-btn--wide os-hold is-done"/);
  assert.match(kitCss, /\.os-hold--outline-stop:not\(\.is-done\)\{/);
});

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

test("dock and toast: summary row, a row of verbs, the toast as a status", () => {
  const dock = html(h(Dock, { summary: "Short $599.20", testId: "d", summaryTestId: "ds" }, h(Button, { tone: "primary" }, "Create proposal")));
  assert.match(dock, /class="os-dock" data-testid="d"><div class="os-dock__row"><button type="button" class="os-dock__sum os-t-label" data-testid="ds">Short \$599\.20<\/button>/);
  assert.match(html(h(Dock, { inline: true, lift: "64px" }, h(DockRow, null, "x"))), /class="os-dock os-dock--inline" style="--os-dock-lift:64px"/);
  const toast = html(h(Toast, { testId: "t" }, "Proposal #5 created"));
  assert.match(toast, /class="os-toast os-t-label" role="status" data-testid="t"/);
  assert.match(html(h(Toast, { leaving: true }, "x")), /is-leaving/);
});

test("skeleton: stand-in text unseen on a well, bars, and an area mode", () => {
  assert.equal(html(h(Skeleton, { testId: "k" }, "$000.00")), '<span class="os-sk" data-testid="k" aria-hidden="true">$000.00</span>');
  assert.equal(html(h(Skeleton, { loading: false, testId: "k" }, "$599.20")), '<span data-testid="k">$599.20</span>');
  assert.match(html(h(Skeleton, { kind: "block" })), /class="os-sk os-sk--block"/);
  assert.match(html(h(SkeletonArea, { testId: "a" }, "x")), /class="os-skeleton" aria-busy="true" data-testid="a"/);
  assert.doesNotMatch(kitCss, /shimmer|os-sk[^{]*\{[^}]*animation/, "still while it fills");
});

test("venue cards: at most three facts, the pick, cost and off states", () => {
  const out = html(
    h(
      VenueCards,
      null,
      h(VenueCard, { name: "Jupiter", best: true, facts: [{ label: "Fee", value: "0.06%" }, { label: "Carry", value: "−11.0%", cost: true }, { label: "Cap", value: "$4.20M" }, { label: "Extra", value: "x" }], testId: "v" }),
      h(VenueCard, { name: "Phoenix", off: true, facts: [{ label: "Carry", value: "−9.4%", cost: true }], note: "Vault trading opens when its check passes" }),
    ),
  );
  assert.match(out, /class="os-vc is-best" data-testid="v"/);
  assert.doesNotMatch(out, /Extra/);
  assert.equal((out.match(/os-vc__cost/g) ?? []).length, 1, "an off venue shows no cost colour");
  assert.match(out, /os-vc is-off/);
});

test("strips, chips and table rows: selected state and test id slots", () => {
  const strip = html(
    h(FlightStrip, {
      state: "you",
      index: "#3",
      kind: "Hedge",
      title: "Short 6.0 SOL on Jupiter",
      amount: "$1,198.20",
      checks: [h(CheckChip, { key: "a", testId: "s09-row-3-warning", tone: "stop" }, "Price −1.9%")],
      selected: true,
      href: "/s/x/proposals/3",
      testId: "s09-row-3",
      slotTestIds: { title: "s09-row-3-title", amount: "s09-row-3-amount" },
    }),
  );
  assert.match(strip, /class="os-strip os-strip--you is-selected" href="\/s\/x\/proposals\/3" aria-current="true" data-testid="s09-row-3"/);
  assert.match(strip, /data-testid="s09-row-3-title"/);
  assert.match(strip, /data-testid="s09-row-3-amount"/);
  assert.match(strip, /class="os-chk os-chk--stop os-tag os-tag--stop" data-testid="s09-row-3-warning"/);
  const plain = html(h(FlightStrip, { state: "waiting", index: "#1", kind: "Send", title: "Send 1 SOL" }));
  assert.doesNotMatch(plain, /aria-current|is-selected|data-testid/, "nothing new without the props");
  type R = { a: string };
  const t = html(h(Table as never, { rows: [{ a: "7Hq3" }], rowKey: (r: R) => r.a, rowTestId: (r: R) => `s19-row-${r.a}`, columns: [{ key: "a", head: "Market", cell: (r: R) => r.a, testId: (r: R) => `s19-row-${r.a}-owner` }] }));
  assert.match(t, /<tr data-testid="s19-row-7Hq3"><td data-testid="s19-row-7Hq3-owner">7Hq3<\/td><\/tr>/);
});

test("glyphs: the screens' glyphs are in the set, decorative by default", () => {
  for (const n of ["phone", "key", "finger", "plus", "minus", "caret", "paste", "scan", "external", "more", "eye"] as const) {
    assert.ok(GLYPH_NAMES.includes(n), n);
    assert.match(html(h(Glyph, { name: n })), /aria-hidden="true"/);
  }
});

test("layout roles: the dialog is at most layout.readingMax wide, the detail column layout.detailMax", () => {
  assert.equal(v("layout.readingMax"), "var(--layout-reading-max)");
  assert.equal(v("layout.detailMax"), "var(--layout-detail-max)");
  assert.equal(Object.keys(PENDING_ROLES).length, 0, "tokens version 4 holds every role");
  assert.match(kitCss, /\.os-sheet\[open\]\{inset:0;margin:auto;width:min\(var\(--layout-reading-max\),calc\(100vw - 48px\)\)/);
  assert.match(kitCss, /\.os-detail\{[^}]*max-width:var\(--layout-detail-max\)/);
  assert.match(html(h(DetailColumn, { testId: "s10" }, "x")), /class="os-detail" data-testid="s10"/);
});

test("the parts page renders every section in the product's voice", () => {
  const out = html(h(Parts, { live: false }));
  for (let i = 12; i <= 22; i++) assert.match(out, new RegExp(`data-testid="kit-${i}"`));
  assert.doesNotMatch(text(out).toLowerCase(), /\b(demo|mock|sample|placeholder|unverified)\b/);
  assert.doesNotMatch(text(out), /[·•]/);
});
