import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { tokens } from "@opensquadron/ui-tokens";
import {
  arrowPositions,
  Banner,
  Button,
  Checks,
  Chevrons,
  EmptyState,
  HoldToConfirm,
  kitCss,
  KeeperTags,
  Loader,
  LOADER_CYCLE_MS,
  Mark,
  MemberVic,
  Quorum,
  Seal,
  Segmented,
  SetRow,
  Tabs,
  Tag,
  vicPlaces,
  WordMark,
} from "../src/index.ts";

const text = (s: string) => s.replace(/<[^>]+>/g, "");

test("mark and word mark are the token paths, unaltered", () => {
  const mark = html(h(Mark));
  for (const d of Object.values(tokens.mark.darts)) assert.ok(mark.includes(`d="${d}"`));
  const wm = html(h(WordMark, { label: "OpenSquadron" }));
  assert.ok(wm.includes(`d="${tokens.wordmark.open}"`) && wm.includes(`d="${tokens.wordmark.squadron}"`));
  assert.match(wm, /role="img" aria-label="OpenSquadron"/);
});

test("loader: the splash flight on a 1240 ms cycle, still under reduced motion", () => {
  assert.equal(LOADER_CYCLE_MS, tokens.splash.dartFlyMs * 2);
  assert.match(html(h(Loader, { label: "Loading" })), /role="status" aria-label="Loading"/);
  assert.match(kitCss, /@keyframes os-flyloop\{0%\{opacity:0;transform:translateY\(var\(--splash-dart-rise\)\)\}50%,80%\{opacity:1;transform:none\}100%\{opacity:0;transform:none\}\}/);
});

test("member count: one chevron per member, the threshold filled, yours in the accent", () => {
  const out = html(h(Chevrons, { members: 4, approve: 2, you: 4 }));
  assert.equal((out.match(/os-chev--on/g) ?? []).length, 2);
  assert.equal((out.match(/os-chev--off/g) ?? []).length, 1);
  assert.equal((out.match(/os-chev--you/g) ?? []).length, 1);
  assert.match(out, /aria-label="2 of 4 approve"/);
});

test("vic: Garnet's lead and wings, two members at 32% and 68%", () => {
  assert.deepEqual(vicPlaces(3), [{ left: "50%", row: 0 }, { left: "15%", row: 1 }, { left: "85%", row: 1 }]);
  assert.deepEqual(vicPlaces(2), [{ left: "32%", row: 0 }, { left: "68%", row: 1 }]);
  assert.equal(vicPlaces(5)[4]!.row, 2);
  const out = html(h(MemberVic, { members: [{ key: "a", label: "Desk" }, { key: "b", label: "You", you: true }, { key: "c", label: "Agent" }], approve: 2 }));
  assert.match(text(out), /2 of 3to approve/);
  assert.match(out, /os-vic__p is-you/);
});

test("approval formation: odd counts lead, even counts pair", () => {
  assert.deepEqual(arrowPositions(3), [[0, 0], [-1, 1], [1, 1]]);
  assert.deepEqual(arrowPositions(2), [[-0.5, 0], [0.5, 0]]);
  const q = html(h(Quorum, { voters: 3, threshold: 2, approved: 1 }));
  assert.match(text(q), /1 of 2Needs 1 more approval/);
  assert.equal((q.match(/os-arrows--on/g) ?? []).length, 1);
});

test("checks grid: a disc per check, the keeper check on the accent", () => {
  const out = html(h(Checks, { items: [{ key: "a", state: "pass", label: "Simulated as vault", detail: "Balances match" }, { key: "b", state: "keeper", label: "Fill by keeper" }] }));
  assert.match(out, /role="list" aria-label="Checks before you sign"/);
  assert.match(out, /os-check--keeper/);
  assert.match(text(out), /Simulated as vaultBalances matchFill by keeper/);
});

test("tags: fixed words, the keeper pair as two tags with no separator", () => {
  assert.match(html(h(Tag, { id: "policy" })), /os-tag--ink os-tag--dashed/);
  assert.match(html(h(Tag, { id: "contradicted" })), /os-tag--stop os-tag--solid/);
  assert.match(html(h(Tag, { id: "experimental" })), /os-tag--review os-tag--dashed/);
  const pair = html(h(KeeperTags));
  assert.equal((pair.match(/class="os-tag /g) ?? []).length, 2);
  assert.doesNotMatch(text(pair), /[·•]/);
});

test("segmented and tabs: one choice, named for assistive technology", () => {
  const seg = html(h(Segmented, { label: "Appearance", value: "day", onChange: () => undefined, options: [{ value: "night", label: "Night" }, { value: "day", label: "Day" }, { value: "system", label: "System" }] }));
  assert.match(seg, /role="radiogroup" aria-label="Appearance"/);
  assert.equal((seg.match(/aria-checked="true"/g) ?? []).length, 1);
  const tabs = html(h(Tabs, { label: "Proposals", value: "open", onChange: () => undefined, options: [{ value: "open", label: "Open", count: 3 }, { value: "done", label: "History" }] }));
  assert.match(tabs, /role="tablist"/);
  assert.match(tabs, /aria-selected="true"[^>]*>Open<span class="os-n">3<\/span>/);
});

test("button: loading swaps in the loader and takes no second press", () => {
  const out = html(h(Button, { tone: "primary", loading: true }, "Approve"));
  assert.match(out, /aria-busy="true"/);
  assert.match(out, /os-loader/);
  assert.doesNotMatch(text(out), /[→›»]/, "no arrow inside a button");
});

test("hold: the label reads once; its inverse copy is drawn from an attribute", () => {
  const out = html(h(HoldToConfirm, { verb: "approve", object: "proposal 3", onConfirm: () => undefined, hint: "Your wallet signs next." }));
  assert.equal(text(out), "Hold to approveYour wallet signs next.");
  assert.match(out, /os-hold__label--on" aria-hidden="true">.*data-label="Hold to approve"/);
  assert.match(out, /class="os-holdhint"/);
});

test("seal, empty state, banner and setting row", () => {
  assert.match(html(h(Seal, { word: "Approved", hint: "Executable after the wait." })), /os-seal os-seal--in" role="status"/);
  assert.match(text(html(h(EmptyState, { title: "No positions" }, "Open one from the hedge planner."))), /No positionsOpen one/);
  assert.match(html(h(Banner, { tone: "stop", title: "Endpoints disagree" })), /os-banner os-banner--stop" role="alert"/);
  assert.match(html(h(SetRow, { glyph: "moon", label: "Appearance", end: "System", href: "/more" })), /<a class="os-setrow" href="\/more">/);
});

test("breakpoints at 720 and 359, desktop at 1100", () => {
  assert.match(kitCss, /@media \(min-width:720px\)\{\s*\.os-t-display/);
  assert.match(kitCss, /@media \(max-width:359px\)\{\.os-t-display/);
  assert.doesNotMatch(kitCss, /900px|380px/);
});
