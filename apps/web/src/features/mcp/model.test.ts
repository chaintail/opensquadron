import { test } from "node:test";
import assert from "node:assert/strict";
import { PairedClientListSchema } from "@opensquadron/contracts";
import { MCP_ENDPOINT_PATH, TOOL_NAMES } from "@opensquadron/contracts/agentic";
import { addressParts, cssMs, endpointOf, pairedAt, splitClients, TOOL_WORDS, toolGroups } from "./model.ts";

test("the address is the server origin and the contract's path; no server, no address", () => {
  assert.equal(endpointOf("https://api.example.org"), `https://api.example.org${MCP_ENDPOINT_PATH}`);
  assert.equal(endpointOf("https://api.example.org/"), "https://api.example.org/mcp");
  assert.equal(endpointOf(""), "");
});

test("an address breaks after each slash and joins back to itself", () => {
  const parts = addressParts("https://api.example.org/mcp");
  assert.deepEqual(parts, ["https:/", "/", "api.example.org/", "mcp"]);
  assert.equal(parts.join(""), "https://api.example.org/mcp");
});

test("13 tools in three groups: 9 read, 3 draft, 1 submit, in the contract's order", () => {
  const groups = toolGroups();
  assert.deepEqual(groups.map((g) => [g.title, g.rows.length]), [["Read", 9], ["Draft", 3], ["Submit", 1]]);
  assert.deepEqual(groups.flatMap((g) => g.rows.map((r) => r.name)), [...TOOL_NAMES]);
  assert.equal(groups[1]?.caption, "Creates nothing");
});

test("every contract tool has a friendly name and none is invented", () => {
  assert.deepEqual(Object.keys(TOOL_WORDS).sort(), [...TOOL_NAMES].sort());
  assert.equal(TOOL_WORDS.analyze_proposal, "Check a proposal");
  assert.equal(TOOL_WORDS.get_policies, "Policy");
});

test("only submit_proposal is private, and no model may call it", () => {
  const rows = toolGroups().flatMap((g) => g.rows);
  assert.deepEqual(rows.filter((r) => !r.modelCallable).map((r) => r.name), ["submit_proposal"]);
  assert.equal(toolGroups().find((g) => g.id === "submit")?.rows[0]?.name, "submit_proposal");
});

const KEY = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";

test("hosted sign-ins are apps and access codes are codes", () => {
  const list = PairedClientListSchema.parse([
    { clientId: "a", name: "ChatGPT", mode: "oauth", key: KEY, scopes: ["read", "write"], pairedAt: 1, lastCallAt: null },
    { clientId: "b", name: "Access code", mode: "local", key: KEY, scopes: ["read"], pairedAt: 2, lastCallAt: 3 },
  ]);
  const { apps, codes } = splitClients(list);
  assert.deepEqual(apps.map((c) => c.clientId), ["a"]);
  assert.deepEqual(codes.map((c) => c.clientId), ["b"]);
});

test("a pairing time reads with its date and a 24-hour clock", () => {
  assert.equal(pairedAt(Date.UTC(2026, 11, 3, 14, 2), "UTC"), "3 Dec 14:02");
  assert.equal(pairedAt(Date.UTC(2026, 11, 3, 0, 5), "UTC"), "3 Dec 00:05");
  assert.equal(pairedAt(Date.UTC(2026, 11, 3, 14, 2), "America/New_York"), "3 Dec 09:02");
});

test("durations read from custom properties", () => {
  assert.equal(cssMs("1100ms", 5), 1100);
  assert.equal(cssMs(" 1.1s ", 5), 1100);
  assert.equal(cssMs("", 1100), 1100);
});
