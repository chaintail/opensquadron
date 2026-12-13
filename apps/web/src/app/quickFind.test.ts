import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoutes } from "./registry.ts";
import { findDestinations } from "./quickFind.ts";
import type { FindScope } from "./quickFind.ts";
import { readFilters } from "../features/proposals/inbox.ts";

const multisig = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const wallet: FindScope = { multisig, canSign: true, pairReady: true, mayPropose: true, mayVote: true, mainnet: true, vaultIndexes: [0, 2, 255] };
const watch = { ...wallet, canSign: false };
const screen = (path: string, title: string, listed = true) => ({ path, title, element: "screen", nav: listed ? { order: 12 } : undefined });
const folder = "/s/:multisig";
const root = "/s/" + multisig;
const { routes, problems } = buildRoutes({
  "../features/assets/route.tsx": screen(folder + "/assets", "Assets"),
  "../features/members/route.tsx": screen(folder + "/members", "Members"),
  "../features/agents/route.tsx": screen(folder + "/agents", "Agents"),
  "../features/send/route.tsx": screen(folder + "/send", "Send", false),
  "../features/swap/route.tsx": screen(folder + "/swap", "Swap", false),
  "../features/create/route.tsx": screen("/create", "Create squadron", false),
  "../features/mcp/route.tsx": { ...screen("/ai-apps", "AI apps"), routes: [screen(folder + "/draft", "Review draft", false)] },
  "../features/sign/route.tsx": screen(folder + "/proposals/:index/sign", "Sign", false),
  "../features/import/route.tsx": screen(folder + "/import", "Import transaction"),
  "../features/squadrons/route.tsx": screen("/squadrons", "Squadrons"),
  "../features/proposals/route.tsx": {
    ...screen(folder + "/proposals", "Proposals"),
    routes: [screen(folder + "/proposals/:index", "Proposal", false)],
  },
  "../features/extras/route.tsx": screen(folder + "/extra", "New report"),
  "../features/hidden/route.tsx": screen(folder + "/private", "Private editor", false),
  "../features/market/route.tsx": screen(folder + "/market/:symbol", "Market"),
});
const results = (query: string, scope = wallet) => findDestinations(routes, scope, query).flatMap(g => g.options);
const first = (query: string, scope = wallet) => results(query, scope)[0]?.href;

test("common pages precede categories, discovered public routes work and private screens stay out", () => {
  assert.deepEqual(problems, []);
  const common = findDestinations(routes, wallet, "")[0]!;
  assert.deepEqual(common.options.map(r => r.feature), ["proposals", "assets", "send", "swap", "members"]);
  assert.equal(first("new report"), root + "/extra");
  assert.equal(results("help").length, results("").length);
  assert.equal(new Set(results("").map(r => r.href)).size, results("").length);
  for (const word of ["private editor", "review draft", "sign proposal", "Market"]) assert.equal(first(word), undefined, word);
});

test("familiar words reach actual pages and stay within the active squadron", () => {
  for (const [words, path] of [
    [" transfer ", "send"], ["Receive", "assets"], ["QR code", "assets"], ["how do I receive funds?", "assets"],
    ["swap", "swap"], ["members", "members"], ["time lock", "members"], ["timelock", "members"], ["threshold", "members"],
  ] as const) assert.equal(first(words), root + "/" + path);
  assert.equal(first("AI"), "/ai-apps");
  assert.equal(first("MCP"), "/ai-apps");
  const other = "11111111111111111111111111111111";
  assert.equal(first("receive", { ...wallet, multisig: other }), "/s/" + other + "/assets");
});

test("vault links use only exact public indexes from this squadron", () => {
  for (const index of [0, 2, 255]) {
    const url = new URL(first("Vault " + index, watch)!, "https://app.invalid");
    assert.equal(url.pathname, root + "/proposals");
    assert.equal(url.searchParams.get("tab"), "active");
    assert.equal(readFilters(url.searchParams, "active", true).vault, String(index));
  }
  for (const value of ["1", "00", "256", "-2", "0&kind=Swap"]) assert.equal(first("vault " + value), undefined);
  assert.equal(first("vault 0", { ...wallet, vaultIndexes: [] }), undefined);
});

test("exact decimal proposal numbers never become JS numbers, instructions or unchecked paths", () => {
  for (const q of ["6", " #6 ", "Proposal #6", "proposal 6"]) assert.equal(first(q), root + "/proposals/6");
  assert.equal(first("18446744073709551615"), root + "/proposals/18446744073709551615");
  for (const q of ["#0", "01", "#01", "-6", "6.0", "1e3", "18446744073709551616", "#6/approve", "#6?sign", "6 7", "💰"]) {
    assert.equal(first(q), undefined, q);
  }
  assert.deepEqual(findDestinations(routes.filter(r => !r.path.includes(":index")), wallet, "#6"), []);
});

test("watching and nonmembers get read destinations without private filters or proposal composers", () => {
  for (const scope of [watch, { ...wallet, mayPropose: false, mayVote: false }]) {
    assert.equal(first("transfer", scope), root + "/proposals?tab=history&kind=Send");
    assert.equal(first("swap", scope), root + "/proposals?tab=history&kind=Swap");
    assert.equal(first("pending votes", scope), root + "/proposals?tab=active&stage=waiting");
    assert.equal(first("import", scope), undefined);
    assert.equal(first("receive", scope), root + "/assets");
    assert.equal(first("#6", scope), root + "/proposals/6");
  }
  assert.equal(first("create", watch), undefined);
  assert.match(results("transfer", { ...wallet, pairReady: false })[0]!.hint, /two RPC endpoints/);
  assert.equal(first("swap", { ...wallet, mainnet: false }), root + "/proposals?tab=history&kind=Swap");
  assert.equal(first("agents", { ...wallet, mainnet: false }), undefined);
});

test("no squadron, bad links or unregistered routes cannot synthesize a destination", () => {
  for (const id of [null, "not-a-key", "//website.example", "../proposals", multisig + "?index=6"]) {
    const scope = { ...watch, multisig: id };
    assert.deepEqual(results("", scope).map(r => r.href), ["/squadrons", "/ai-apps"]);
    assert.equal(first("#6", scope), undefined);
    assert.equal(first("pending votes", scope), undefined);
  }
  for (const q of ["", "swap", "help", "pending votes", "#6"]) assert.deepEqual(findDestinations([], wallet, q), []);
});

test("each deep link uses the actual inbox selectors, never the search text", () => {
  for (const [input, tab, stage, kind] of [
    ["pending votes", "active", "vote", "all"], ["waiting", "active", "waiting", "all"],
    ["ready", "active", "ready", "all"], ["blocked", "active", "blocked", "all"],
    ["transfer history", "history", "all", "Send"], ["swap history", "history", "all", "Swap"],
  ] as const) {
    const href = new URL(first(input)!, "https://app.invalid");
    assert.equal(href.pathname, root + "/proposals");
    assert.equal(href.searchParams.get("tab"), tab);
    assert.deepEqual(readFilters(href.searchParams, tab, false), { kind, stage, vault: "all" });
    assert.equal(href.searchParams.has("q"), false);
  }
  assert.equal(results("private memo").length, 0);
});
