import { test } from "node:test";
import assert from "node:assert/strict";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { parseSite, SITES, validVault, labelOf } from "./sites.ts";
import { freshEvent, requestOf } from "./companion.ts";
import { transferBytes } from "../import/check/transfer.ts";

const multisig = multisigPda(snapshot.createKey);
const vaults = [0, 1, 255].map((index) => ({ index, address: vaultPda(multisig, index) }));
const address = vaults[1]!.address;
const origin = "https://trade.example.test";
const id = "c6eb1624-e7e4-4831-a94e-69bced2a47ba";
function wire(version: "legacy" | "v0" = "v0") {
  return Buffer.from(transferBytes({ vault: address, to: vaults[0]!.address, lamports: 100n, version }));
}

test("choose one canonical public origin and recognize curated hosts", () => {
  for (const site of SITES) assert.equal(parseSite(site.origin.slice(8).toUpperCase() + "/"), site);
  assert.equal(parseSite("  HTTPS://TRADE.example.test/  ")?.origin, origin);
  assert.equal(parseSite("jup.ag.example.test")?.kind, "site");
  assert.equal(parseSite("long-" + "a".repeat(58) + ".test")?.kind, "site");
});

test("decline credentials, paths, query data, unsupported schemes, internal addresses and deceptive separators", () => {
  for (const value of ["", "localhost", "127.0.0.1", "[::1]", "0x7f.0.0.1", "app.opensquadron.com", "app.opensquadron.com.",
    "http://jup.ag", "javascript:void(0)", "a.b", "https:///a.test", "//a.test", "https://a.test:443",
    "jup.ag/home", "jup.ag#sign", "https://a.test?token=example", "a.test@b.test", "a..test", "a.test\\b.test",
    "-sub.test", "a-.test", "a." + "x".repeat(64) + ".test", "a_test.com", "а.test", "a.test\u200b"]) {
    assert.equal(parseSite(value), null, value);
  }
});

test("bind index, exact derived address and squadron to one unique vault", () => {
  for (const v of vaults) assert.ok(validVault(multisig, vaults, v));
  const selected = vaults[1]!;
  assert.equal(labelOf({ ...selected, name: "  " }), "Vault 1");
  assert.equal(labelOf({ ...selected, name: "  Savings " }), "Savings");
  for (const vault of [{ index: -1, address }, { index: 256, address }, { index: 0.1, address },
    { index: 0, address }, { index: 1, address: vaults[0]!.address }]) {
    assert.equal(validVault(multisig, [vault], vault), false);
  }
  for (const list of [[], [vaults[0]!], [{ index: 1, address: vaults[0]!.address }], [...vaults, selected],
    [...vaults, { index: 2, address }], [...vaults, { index: 1, address: "?" }]]) {
    assert.equal(validVault(multisig, list, selected), false);
  }
  assert.equal(validVault(address, vaults, selected), false);
  assert.equal(validVault("", vaults, selected), false);
});

test("pass canonical single-signer unsigned envelopes to the independent review decoder", () => {
  for (const version of ["legacy", "v0"] as const) {
    const transaction = wire(version).toString("base64");
    assert.deepEqual(requestOf({ kind: "request", id, transaction, address, origin }, origin, address), { id, transaction });
  }
});

test("refuse altered session, populated signatures and malformed wire data before review", () => {
  const good = { kind: "request", id, transaction: wire().toString("base64"), address, origin };
  for (const changed of [{ kind: "submit" }, { id: "-".repeat(36) }, { origin: origin + ".com" }, { address: multisig },
    { transaction: good.transaction + "\n" }, { transaction: [] }, { transaction: "a".repeat(1648) }, { transaction: "!" }])
    assert.equal(requestOf({ ...good, ...changed }, origin, address), null);
  for (const offset of [0, 1, 64, 65, 66]) {
    const bytes = wire();
    bytes[offset] = 2;
    assert.equal(requestOf({ ...good, transaction: bytes.toString("base64") }, origin, address), null);
  }
});

test("the worker receipt must fall within the active grant and recent delivery window", () => {
  const start = 10_000;
  const expiry = start + 900_000;
  const received = start + 500;
  assert.equal(freshEvent(received, expiry, start, expiry, received), true);
  assert.equal(freshEvent(received, expiry, start, expiry, received + 29_999), true);
  for (const stamp of [undefined, "10500", NaN, received + 0.1, start - 1, received + 1]) {
    assert.equal(freshEvent(stamp, expiry, start, expiry, received), false);
  }
  assert.equal(freshEvent(received, expiry, start, expiry, received + 30_000), false);
  assert.equal(freshEvent(received, expiry + 1, start, expiry, received), false);
  assert.equal(freshEvent(expiry - 1, expiry, start, expiry, expiry), false);
  assert.equal(freshEvent(received, expiry + 1000, start, expiry + 1000, received), false);
});
