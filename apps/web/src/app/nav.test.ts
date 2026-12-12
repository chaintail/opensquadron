import { test } from "node:test";
import assert from "node:assert/strict";
import { moreGroups, sideGroups, tabItems } from "./nav.ts";

const item = (feature: string, label = feature) => ({ feature, href: `/${feature}`, label });
const squad = ["overview", "assets", "proposals", "risk", "apps", "limits", "agents", "positions", "market", "hedge", "activity", "policy", "import", "members", "health", "squadrons", "addressbook", "notifications", "settings", "connect", "mcp", "proof"].map((f) => item(f));
const global = ["squadrons", "addressbook", "notifications", "settings", "connect", "mcp", "proof"].map((f) => item(f));

test("with a squadron open the tabs are Overview, Assets, Proposals and Apps, then More", () => {
  const { tabs, rest } = tabItems(squad);
  assert.deepEqual(tabs.map((t) => t.feature), ["overview", "assets", "proposals", "apps"]);
  assert.equal(rest.length, squad.length - 4);
});

test("before a squadron is open the tab bar holds three items and More, so every label fits", () => {
  const { tabs, rest } = tabItems(global);
  assert.deepEqual(tabs.map((t) => t.feature), ["squadrons", "addressbook", "notifications"]);
  assert.ok(rest.length > 0);
});

test("the sidebar groups the screens as Onyx does and keeps Settings and Proof for the foot", () => {
  const { groups, foot } = sideGroups(squad);
  assert.deepEqual(groups.map((g) => g.title), ["Treasury", "Hedging", "Squadron", "App"]);
  assert.deepEqual(groups[0]!.items.map((i) => i.feature), ["overview", "assets", "proposals", "apps", "activity"]);
  assert.deepEqual(groups[1]!.items.map((i) => i.feature), ["positions", "hedge", "risk", "market"]);
  assert.deepEqual(groups[2]!.items.map((i) => i.feature), ["members", "limits", "health", "policy", "agents", "import"]);
  assert.deepEqual(foot.map((i) => i.feature), ["settings", "proof"]);
  const all = [...groups.flatMap((g) => g.items), ...foot].map((i) => i.feature).sort();
  assert.deepEqual(all, squad.map((i) => i.feature).sort(), "every screen has a place: no hidden routes");
});

test("More lists every screen the tab bar leaves out", () => {
  const listed = moreGroups(squad).flatMap((g) => g.items.map((i) => i.feature));
  assert.ok(!listed.includes("overview") && listed.includes("positions") && listed.includes("settings"));
  assert.equal(listed.length + 4, squad.length);
});

test("Risk moves to More when the Apps destination is available", () => {
  assert.ok(moreGroups(squad).some((group) => group.items.some((i) => i.feature === "risk")));
  const { tabs, rest } = tabItems(squad.filter((i) => i.feature !== "apps"));
  assert.deepEqual(tabs.map((t) => t.feature), ["overview", "assets", "proposals", "risk"]);
  assert.equal(rest.some((i) => i.feature === "risk"), false);
});
