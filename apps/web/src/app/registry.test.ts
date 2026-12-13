import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoutes } from "./registry.ts";
import { matchRoute } from "./match.ts";

const Component = () => null;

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

