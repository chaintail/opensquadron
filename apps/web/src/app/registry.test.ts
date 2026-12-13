import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPanels, buildRoutes, navRoutes, orderedPanels, parsePath } from "./registry.ts";
import { fillPath, isNestedReview, matchRoute } from "./match.ts";

const Component = () => null;

test("a feature folder with a route.tsx becomes a route and a navigation entry", () => {
  const { routes, problems } = buildRoutes({
    "../features/assets/route.tsx": { path: "/s/:multisig/assets", title: "Assets", nav: { order: 30 }, element: Component },
    "../features/settings/route.tsx": { path: "/settings", title: "Settings", nav: { order: 90 }, element: Component },
    "../features/overview/route.tsx": { path: "/s/:multisig", title: "Overview", nav: { order: 10, label: "Home" }, element: Component },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(navRoutes(routes).map((r) => r.feature), ["overview", "assets", "settings"]);
});

test("extra routes from one folder are routable but never in navigation", () => {
  const { routes, problems } = buildRoutes({
    "../features/proposals/route.tsx": {
      path: "/s/:multisig/proposals", title: "Proposals", nav: { order: 20 }, element: Component,
      routes: [{ path: "/s/:multisig/p/:index", title: "Proposal", element: Component }],
    },
  });
  assert.deepEqual(problems, []);
  assert.equal(routes.length, 2);
  assert.equal(navRoutes(routes).length, 1);
  const m = matchRoute(routes, "/s/SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu/p/7");
  assert.equal(m?.route.title, "Proposal");
  assert.deepEqual(m?.params, { multisig: "SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu", index: "7" });
});

test("a module that breaks the convention is reported and the rest still load", () => {
  const { routes, problems } = buildRoutes({
    "../features/a/route.tsx": { path: "/a", title: "A", element: Component },
    "../features/b/route.tsx": { path: "a", title: "B", element: Component },
    "../features/c/route.tsx": { path: "/c", title: "", element: Component },
    "../features/d/route.tsx": { path: "/d", title: "D" },
    "../features/e/route.tsx": { path: "/a", title: "E", element: Component },
    "../features/f/route.tsx": { path: "/f", title: "F", element: Component, routes: [{ path: "/g", title: "G", element: Component, nav: { order: 1 } }] },
  });
  assert.deepEqual(routes.map((r) => r.feature), ["a", "f"]);
  assert.equal(problems.length, 5);
  assert.ok(problems.some((p) => p.file.includes("/e/") && p.message.includes("already registered by a")));
});

test("routes that differ only in parameter names collide", () => {
  const { problems } = buildRoutes({
    "../features/x/route.tsx": { path: "/s/:multisig", title: "X", element: Component },
    "../features/y/route.tsx": { path: "/s/:address", title: "Y", element: Component },
  });
  assert.equal(problems.length, 1);
});

test("static segments win over parameters", () => {
  const { routes } = buildRoutes({
    "../features/squadron/route.tsx": { path: "/s/:multisig", title: "Overview", element: Component },
    "../features/create/route.tsx": { path: "/s/new", title: "Create squadron", element: Component },
  });
  assert.equal(matchRoute(routes, "/s/new")?.route.feature, "create");
  assert.equal(matchRoute(routes, "/s/abc")?.route.feature, "squadron");
  assert.equal(matchRoute(routes, "/s/abc/")?.route.feature, "squadron");
  assert.equal(matchRoute(routes, "/s"), null);
});

test("paths are checked", () => {
  assert.deepEqual(parsePath("/"), []);
  assert.equal(typeof parsePath("/a/"), "string");
  assert.equal(typeof parsePath("/a/:x/:x"), "string");
  assert.equal(typeof parsePath("/a b"), "string");
});

test("fillPath needs every parameter", () => {
  const segs = parsePath("/s/:multisig/assets");
  assert.ok(Array.isArray(segs));
  assert.equal(fillPath(segs, { multisig: "abc" }), "/s/abc/assets");
  assert.equal(fillPath(segs, {}), null);
});

test("panels register by folder and render in the given order", () => {
  const Venue = () => null;
  const Why = () => null;
  const { panels, problems } = buildPanels({
    "../panels/why/panel.tsx": { default: Why },
    "../panels/venue/panel.tsx": { default: Venue },
    "../panels/broken/panel.tsx": { Panel: Venue },
  });
  assert.equal(problems.length, 1);
  assert.deepEqual(orderedPanels(panels, ["venue", "intel", "why"]).map((p) => p.id), ["venue", "why"]);
});

test("a screen that is not merged has no route and no entry; its folder alone adds both", () => {
  const merged = {
    "../features/overview/route.tsx": { path: "/s/:multisig", title: "Overview", nav: { order: 10 }, element: Component },
    "../features/positions/route.tsx": { path: "/s/:multisig/positions", title: "Positions", nav: { order: 40 }, element: Component },
  };
  const before = buildRoutes(merged).routes;
  assert.deepEqual(navRoutes(before).map((r) => r.feature), ["overview", "positions"]);
  assert.equal(matchRoute(before, "/s/SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu/risk"), null);

  const after = buildRoutes({
    ...merged,
    "../features/risk/route.tsx": { path: "/s/:multisig/risk", title: "Risk", nav: { order: 45 }, element: Component },
    "../features/health/route.tsx": { path: "/s/:multisig/health", title: "Health", nav: { order: 70 }, element: Component },
  }).routes;
  assert.deepEqual(navRoutes(after).map((r) => r.feature), ["overview", "positions", "risk", "health"]);
  assert.equal(matchRoute(after, "/s/SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu/risk")?.route.feature, "risk");
});

test("only an explicitly linked proposal bypasses the shell’s remembered squadron and member queue", () => {
  const path = "/s/:multisig/proposals/:index";
  assert.ok(isNestedReview(path, "?review=nested&network=mainnet-beta"));
  assert.ok(isNestedReview(path, "?network=devnet&review=nested"));
  assert.ok(isNestedReview(path, "?review=nested"));
  assert.ok(isNestedReview(path, "?review=invalid&review=nested"));
  for (const route of [undefined, "/s/:multisig", "/s/:multisig/proposals", path + "/approve", "/settings"]) {
    assert.equal(isNestedReview(route, "?review=nested"), false);
  }
  for (const query of ["", "?tab=active", "?review=nested-member", "?name=review%3Dnested"]) {
    assert.equal(isNestedReview(path, query), false);
  }
});
