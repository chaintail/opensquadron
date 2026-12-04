/**
 * Settings accept an endpoint pair only when the signing read would accept it too: two different
 * providers, by the same rule SolanaRpc applies (QA-03a LOW-2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, defaultSettings, endpointPair } from "./settings.ts";

test("one operator's subdomains or ports are refused, as the signing read refuses them", () => {
  const none = defaultSettings({ serverUrl: "" });
  const sub = applyPatch(none, { rpcPrimary: "https://east.one-vendor.example", rpcSecondary: "https://west.one-vendor.example" });
  assert.deepEqual(sub, { ok: false, error: { field: "rpcSecondary", problem: "sameHost" } });
  const ports = applyPatch(none, { rpcPrimary: "https://rpc.one-vendor.example:8443", rpcSecondary: "https://rpc.one-vendor.example:9443" });
  assert.deepEqual(ports, { ok: false, error: { field: "rpcSecondary", problem: "sameHost" } });
  const stored = { ...none, rpcPrimary: "https://east.one-vendor.example", rpcSecondary: "https://west.one-vendor.example" };
  const pair = endpointPair(stored);
  assert.equal(pair.ok, false);
  assert.equal(!pair.ok && pair.problem, "sameHost");
  const two = applyPatch(none, { rpcPrimary: "https://east.one-vendor.example", rpcSecondary: "https://rpc.other-vendor.example" });
  assert.ok(two.ok && endpointPair(two.settings).ok);
});
