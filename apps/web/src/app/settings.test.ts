import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, defaultSettings, parseStored, SECONDARY_PUBLIC_RPC, serialize } from "./settings.ts";

const hosted = { serverUrl: "https://api.opensquadron.example" };

test("both endpoints on one host are refused", () => {
  const r = applyPatch(defaultSettings(hosted), { rpcSecondary: "https://api.opensquadron.example/other" });
  assert.deepEqual(r, { ok: false, error: { field: "rpcSecondary", problem: "sameHost" } });
  const q = applyPatch(defaultSettings(hosted), { rpcPrimary: "https://other.publicnode.com/x" });
  assert.deepEqual(q, { ok: false, error: { field: "rpcPrimary", problem: "sameHost" } });
});

test("reload preserves a relative /v1/rpc primary and swapped primary/secondary pairs without premature same-host drops", () => {
  // Relative /v1/rpc resolves against serverUrl and survives reload alongside an independent secondary.
  const relRaw = JSON.stringify({
    version: 1,
    network: "mainnet-beta",
    serverUrl: "https://api.opensquadron.example",
    rpcPrimary: "/v1/rpc",
    rpcSecondary: "https://custom-secondary.example",
    explorer: "solscan",
  });
  const rel = parseStored(relRaw, hosted);
  assert.equal(rel.rpcPrimary, "https://api.opensquadron.example/v1/rpc");
  assert.equal(rel.rpcSecondary, "https://custom-secondary.example");

  // Swapping primary to the default secondary host while secondary moves elsewhere must survive reload.
  const swappedRaw = JSON.stringify({
    version: 1,
    network: "mainnet-beta",
    serverUrl: "https://api.opensquadron.example",
    rpcPrimary: SECONDARY_PUBLIC_RPC["mainnet-beta"],
    rpcSecondary: "https://api.opensquadron.example/v1/rpc",
    explorer: "solscan",
  });
  const swapped = parseStored(swappedRaw, hosted);
  assert.equal(swapped.rpcPrimary, SECONDARY_PUBLIC_RPC["mainnet-beta"]);
  assert.equal(swapped.rpcSecondary, "https://api.opensquadron.example/v1/rpc");

  // Same-provider pair in storage still drops the second endpoint and keeps the first.
  const sameRaw = JSON.stringify({
    version: 1,
    network: "mainnet-beta",
    serverUrl: "",
    rpcPrimary: "https://a.rpcpool.com",
    rpcSecondary: "https://b.rpcpool.com",
    explorer: "solscan",
  });
  const same = parseStored(sameRaw, { serverUrl: "" });
  assert.equal(same.rpcPrimary, "https://a.rpcpool.com");
  assert.equal(same.rpcSecondary, null);
});

test("endpoints must be https, or http on this machine, with no credentials", () => {
  const s = defaultSettings(hosted);
  assert.equal(applyPatch(s, { rpcPrimary: "http://rpc.example" }).ok, false);
  assert.equal(applyPatch(s, { rpcPrimary: ["https://", "u", ":", "p", "@rpc.example"].join("") }).ok, false);
  assert.equal(applyPatch(s, { rpcPrimary: "not a url" }).ok, false);
  assert.equal(applyPatch(s, { rpcPrimary: "http://127.0.0.1:8899" }).ok, true);
  assert.equal(applyPatch(s, { serverUrl: "https://api.example/path" }).ok, false);
});

test("stored settings round-trip; bad fields fall back to defaults", () => {
  const r = applyPatch(defaultSettings(hosted), { network: "devnet", explorer: "solana-explorer", rpcPrimary: "https://rpc.example" });
  assert.ok(r.ok);
  assert.deepEqual(parseStored(serialize(r.settings), hosted), r.settings);
  const bad = parseStored(JSON.stringify({ network: "moon", rpcPrimary: "ftp://x", explorer: "solscan" }), hosted);
  assert.deepEqual(bad, defaultSettings(hosted));
  assert.deepEqual(parseStored("{", hosted), defaultSettings(hosted));
});

