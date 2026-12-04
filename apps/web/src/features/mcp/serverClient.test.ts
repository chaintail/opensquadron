import { test } from "node:test";
import assert from "node:assert/strict";
import { serverClient } from "./serverClient.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const KEY = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const app = { clientId: "c1", name: "ChatGPT", mode: "oauth", key: KEY, scopes: ["read"], pairedAt: 1_700_000_000_000, lastCallAt: null };
const code = { clientId: "k1", name: "Access code", mode: "local", key: KEY, scopes: ["read"], pairedAt: 1_700_000_000_000, lastCallAt: null };

test("the list is read with the member session and checked against the contract", async () => {
  const calls: string[] = [];
  const client = serverClient("https://api.example.org", async (url, init) => {
    calls.push(`${init?.method} ${url} ${init?.credentials}`);
    return json([app]);
  });
  assert.deepEqual(await client.list(), [app]);
  assert.deepEqual(calls, ["GET https://api.example.org/v1/mcp/clients include"]);
});

test("a list the contract does not accept fails the read", async () => {
  await assert.rejects(serverClient("https://api.example.org", async () => json([{ ...app, scopes: [] }])).list());
  await assert.rejects(serverClient("https://api.example.org", async () => json({ clients: [] })).list());
});

test("no server and a refusal both fail the call", async () => {
  await assert.rejects(serverClient("", async () => json([])).list());
  await assert.rejects(serverClient("https://api.example.org", async () => json({}, 401)).list());
  await assert.rejects(serverClient("https://api.example.org", async () => json({}, 500)).remove("c1"));
});

test("removing sends one DELETE with the id as one path segment", async () => {
  const seen: string[] = [];
  const client = serverClient("https://api.example.org", async (url, init) => {
    seen.push(`${init?.method} ${url}`);
    return new Response(null, { status: 204 });
  });
  await client.remove("a/b c");
  assert.deepEqual(seen, ["DELETE https://api.example.org/v1/mcp/clients/a%2Fb%20c"]);
});

test("a new code comes back once with its client row", async () => {
  const made = await serverClient("https://api.example.org", async () => json({ client: code, code: "ABCD-EFGH" })).createCode();
  assert.deepEqual(made, { client: code, code: "ABCD-EFGH" });
});

test("a code answer without a code or a local client is refused", async () => {
  await assert.rejects(serverClient("https://api.example.org", async () => json({ client: code })).createCode());
  await assert.rejects(serverClient("https://api.example.org", async () => json({ client: app, code: "ABCD" })).createCode());
  await assert.rejects(serverClient("https://api.example.org", async () => json({ client: code, code: "" })).createCode());
});
