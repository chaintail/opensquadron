// The ONYX-WEB review's kit findings (review-onyx-web-codex.md), held by rule and by render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Gauge, HoldFace, kitCss, Segmented, SkeletonArea, Sparkline, Tabs } from "../src/index.ts";

const rule = (selector: string): string => {
  const i = kitCss.indexOf(`${selector}{`);
  assert.ok(i >= 0, `no rule for ${selector}`);
  return kitCss.slice(i, kitCss.indexOf("}", i) + 1);
};

test("B02: the copy button and an explained term reach 48 px", () => {
  assert.match(rule(".os-copy::after"), /inset:-8px\}/, "32 px drawn, 8 px out on every side");
  assert.match(rule(".os-term::after"), /height:var\(--layout-touch-target\)/);
});

test("B03: on the cancel hold only the face label is red; the copy on the fill is text.inverse", () => {
  assert.match(kitCss, /\.os-hold--outline-stop:not\(\.is-done\) \.os-hold__label:not\(\.os-hold__label--on\)\{color:var\(--color-verdict-stop\)\}/);
  assert.match(kitCss, /\.os-hold--outline-stop \.os-hold__label--on\{color:var\(--color-text-inverse\)\}/);
});

test("B07: the fill is revealed, not stretched, so its ticks keep the 10 px pitch", () => {
  const fill = rule(".os-hold__fill");
  assert.match(fill, /clip-path:inset\(0 calc\(100% - var\(--os-p\) \* 100%\) 0 0\)/);
  assert.doesNotMatch(fill, /scaleX/);
  const out = html(h(HoldFace, { verb: "approve", object: "proposal 3", phase: "holding", progress: 0.55 }));
  assert.doesNotMatch(out, /scaleX/);
  assert.match(out, /--os-p:0\.55/);
});

test("B08 and B09: the agent tile is surface.field under a full hatch; cents are text.secondary", () => {
  assert.match(kitCss, /\.os-strip--agent \.os-strip__ik\{background:var\(--color-surface-field\)\}/);
  assert.doesNotMatch(rule(".os-strip--agent .os-strip__ik::before"), /opacity/);
  assert.match(rule(".os-display__cents"), /color:var\(--color-text-secondary\)/);
});

test("H01: reduced motion makes every animation and transition instant, keeping the sheet's fade", () => {
  const i = kitCss.indexOf("@media (prefers-reduced-motion:reduce){\n  *:not(.os-sheet__panel)");
  assert.ok(i >= 0);
  const block = kitCss.slice(i, kitCss.indexOf("\n}", i));
  assert.match(block, /transition-duration:\.001ms!important/);
  assert.match(block, /animation-duration:\.001ms!important/);
  assert.match(block, /:is\(\.os-btn,[^)]*\):active\{transform:none!important/);
  assert.match(block, /\.os-sheet\[open\] \.os-sheet__panel[^{]*\{animation-name:os-fade-in/);
});

test("H02 and M03: the segment thumb slides; radios and tabs are one tab stop", () => {
  assert.match(kitCss, /\.os-seg\.is-live::before\{transition:transform var\(--motion-normal\)/);
  const seg = html(h(Segmented, { label: "Theme", value: "day", onChange: () => undefined, options: [{ value: "night", label: "Night" }, { value: "day", label: "Day" }, { value: "system", label: "System" }] }));
  assert.equal((seg.match(/tabindex="0"/g) ?? []).length, 1);
  assert.match(seg, /aria-checked="true" tabindex="0"/);
  const tabs = html(h(Tabs, { label: "Proposals", value: "open", onChange: () => undefined, options: [{ value: "open", label: "Open", controls: "p-open" }, { value: "history", label: "History" }] }));
  assert.equal((tabs.match(/tabindex="-1"/g) ?? []).length, 1);
  assert.match(tabs, /aria-controls="p-open"/);
});

test("M02: a disabled icon button neither scales nor tints", () => {
  assert.match(kitCss, /\.os-iconbtn:active:not\(:disabled\):not\(\[aria-disabled=true\]\)\{transform/);
});

test("H06: a gauge can be graduated, major ticks labelled", () => {
  const out = html(h(Gauge, { value: "38", label: "Exposure 38%", scale: [{ at: "0", label: "0%" }, { at: "25" }, { at: "50", label: "50%" }] }));
  assert.match(out, /os-gauge__scale/);
  assert.equal((out.match(/<i /g) ?? []).filter(Boolean).length >= 3, true);
  assert.match(out, /class="is-major"[^>]*><\/i><span[^>]*>0%<\/span>/);
});

test("H06: a major tick ends above its label, and the label fits inside the scale", () => {
  const px = (re: RegExp) => Number((re.exec(kitCss) ?? [])[1]);
  const major = px(/\.os-gauge__scale i\.is-major\{height:(\d+)px/);
  const top = px(/\.os-gauge__scale span\{position:absolute;top:(\d+)px/);
  const size = px(/\.os-gauge__scale span\{[^}]*font-size:(\d+)px;line-height:1;/);
  const height = px(/\.os-gauge__scale\{position:relative;height:(\d+)px/);
  assert.equal(major, 10, "the tick keeps its length");
  assert.ok(top > major, `label top ${top} px clears the ${major} px major tick`);
  assert.ok(top + size <= height, `label bottom ${top + size} px inside the ${height} px scale`);
});

test("H07: the sparkline is probed by pointer and keys; the static form keeps its end dot", () => {
  const out = html(h(Sparkline, { values: ["1", "2", "3"], label: "Value" }));
  assert.match(out, /tabindex="0"/);
  assert.match(out, /aria-live="polite"/);
  assert.match(out, /os-spark__end/);
  assert.doesNotMatch(html(h(Sparkline, { values: ["1", "2"], label: "Value", probe: false })), /tabindex/);
});

test("H08: a loading area hides its stand-in from assistive technology and says Loading", () => {
  const out = html(h(SkeletonArea, { loading: true }, h("span", null, "Vault 0")));
  assert.match(out, /role="status"[^>]*>Loading</);
  assert.match(out, /aria-hidden="true" inert=""/);
  assert.doesNotMatch(html(h(SkeletonArea, { loading: false }, "x")), /aria-busy|inert/);
  assert.match(kitCss, /\.os-skeleton :is\(\.os-strip__me>\*/);
});
