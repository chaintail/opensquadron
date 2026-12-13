import { test } from "node:test";
import assert from "node:assert/strict";
import { serverClient, verifyEndpoint } from "./serverClient.ts";

const origin = "https://api.example.org";
const key = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const app = { clientId: "g".repeat(43), name: "Example", mode: "oauth", key, scopes: ["read"], pairedAt: 2, lastCallAt: null };
const json = (body: unknown) => Response.json(body);

test("only the member request function can list apps, with a cancellation signal", async () => {
  const controller = new AbortController();
  const client = serverClient(origin, key, async (url, init) => {
    assert.equal(url, origin + "/v1/mcp/clients");
    assert.equal(init?.method, "GET");
    assert.equal(init?.signal, controller.signal);
    return json([app]);
  });
  assert.deepEqual(await client.list(controller.signal), [app]);
});

test("refuse broken, duplicate, cross-account and local responses", async () => {
  for (const bad of [null, {}, [app, app], [{ ...app, key: "11111111111111111111111111111111" }],
    [{ ...app, clientId: ".." }], [{ ...app, mode: "local" }], [{ ...app, scopes: ["vote"] }]]) {
    await assert.rejects(serverClient(origin, key, async () => json(bad)).list());
  }
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(serverClient(origin, key, async () => Response.json([], { status })).list());
  }
});

test("removal only accepts an issued public id and an empty 204 response", async () => {
  let calls = 0;
  const client = serverClient(origin, key, async (url, init) => {
    calls++;
    assert.equal(url, origin + "/v1/mcp/clients/" + app.clientId);
    assert.equal(init?.method, "DELETE");
    return new Response(null, { status: 204 });
  });
  for (const id of ["", "a/b", "..", "a.b", "a".repeat(42), "a".repeat(44)]) await assert.rejects(client.remove(id));
  await client.remove(app.clientId);
  assert.equal(calls, 1);
  await assert.rejects(serverClient(origin, key, async () => json({})).remove(app.clientId));
  await assert.rejects(serverClient(origin, key, async () => new Response(null, { status: 401 })).remove(app.clientId));
});

test("setup verifies the configured resource, issuer, header mode and read support without credentials", async () => {
  const signal = new AbortController().signal;
  const discovery = { resource: origin + "/mcp", authorization_servers: [origin],
    scopes_supported: ["read", "write"], bearer_methods_supported: ["header"] };
  assert.equal(await verifyEndpoint(origin, signal, async (url, init) => {
    assert.equal(url, origin + "/.well-known/oauth-protected-resource");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.headers, undefined);
    return json(discovery);
  }), discovery.resource);
  for (const change of [{ resource: origin + "/other" }, { authorization_servers: [origin, "https://elsewhere.example"] },
    { scopes_supported: ["write"] }, { bearer_methods_supported: [] }]) {
    await assert.rejects(verifyEndpoint(origin, signal, async () => json({ ...discovery, ...change })));
  }
  await assert.rejects(verifyEndpoint(origin, signal, async () => new Response("<html>")));
});
