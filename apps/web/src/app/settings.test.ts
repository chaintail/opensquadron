import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, defaultSettings, endpointPair, explorerUrl, parseStored, PUBLIC_RPC, readEndpoint, SECONDARY_PUBLIC_RPC, serialize } from "./settings.ts";
import { isAddress, shortAddress } from "./address.ts";

const hosted = { serverUrl: "https://api.opensquadron.example" };

test("the hosted default pair is the server proxy as primary and the browser-accessible public secondary", () => {
  const s = defaultSettings(hosted);
  const pair = endpointPair(s);
  assert.ok(pair.ok);
  assert.deepEqual(pair.pair, ["https://api.opensquadron.example/v1/rpc", SECONDARY_PUBLIC_RPC["mainnet-beta"]]);
  assert.equal(pair.pair[1], "https://solana-rpc.publicnode.com");
  assert.equal(readEndpoint(s), "https://api.opensquadron.example/v1/rpc");
});

test("a user-set RPC replaces the primary endpoint and becomes the read endpoint", () => {
  const r = applyPatch(defaultSettings(hosted), { rpcPrimary: "https://rpc.mine.example/?key=k" });
  assert.ok(r.ok);
  assert.deepEqual(endpointPair(r.settings).ok && endpointPair(r.settings), { ok: true, pair: ["https://rpc.mine.example/?key=k", SECONDARY_PUBLIC_RPC["mainnet-beta"]] });
  assert.equal(readEndpoint(r.settings), "https://rpc.mine.example/?key=k");
});

test("with no server the pair needs a second endpoint", () => {
  const s = defaultSettings({ serverUrl: "" });
  const pair = endpointPair(s);
  assert.equal(pair.ok, false);
  assert.equal(!pair.ok && pair.problem, "secondMissing");
  assert.equal(readEndpoint(s), PUBLIC_RPC["mainnet-beta"]);
  const r = applyPatch(s, { rpcSecondary: "https://second.example" });
  assert.ok(r.ok && endpointPair(r.settings).ok);
});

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

test("explorer links follow the network", () => {
  const s = defaultSettings(hosted);
  assert.equal(explorerUrl(s, "tx", "abc"), "https://solscan.io/tx/abc");
  const d = applyPatch(s, { network: "devnet", explorer: "solana-explorer" });
  assert.ok(d.ok);
  assert.equal(explorerUrl(d.settings, "address", "abc"), "https://explorer.solana.com/address/abc?cluster=devnet");
});

test("addresses", () => {
  assert.equal(isAddress("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"), true);
  assert.equal(isAddress("11111111111111111111111111111111"), true);
  assert.equal(isAddress("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pC0"), false);
  assert.equal(isAddress("abc"), false);
  assert.equal(shortAddress("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"), "SQDS…2pCf");
});
