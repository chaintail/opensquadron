import { test } from "node:test";
import assert from "node:assert/strict";
import { followUps, matches, REMEMBER_MS, reviewed } from "./outcome.ts";
import type { Receipts, Scope } from "./outcome.ts";

const scope: Scope = {
  network: "mainnet-beta", multisig: "current", signer: "member",
  vault: { index: 1, address: "vault1", name: "Private name" },
};
const now = 1_750_000_000_000;
const empty = { kind: "empty" } as const;
const clean: Receipts = { payment: empty, swap: empty };
const index = "18446744073709551615";
const saved = { kind: "pending" as const, receipt: { signature: "local", index, lastValidBlockHeight: 123 } };

test("only a submitted callback can link a positive canonical u64", () => {
  const result = { status: "submitted" as const, index, origin: "never retain", transaction: "never retain" };
  const outcome = reviewed(scope, "payment", result, empty, now)!;
  assert.deepEqual(outcome, {
    status: "submitted", index, kind: "payment", at: now, signer: "member",
    multisig: "current", vaultIndex: 1, vaultAddress: "vault1",
  });
  const action = followUps(scope, clean, outcome, now)[0]!;
  assert.equal(action.href, "/s/current/proposals/" + index);
  assert.equal(action.label, "Open proposal #" + index);
  for (const bad of ["", "01", "1e3", "0", "-1", "18446744073709551616", "2?site=x", "2#fragment"])
    assert.equal(reviewed(scope, "payment", { ...result, index: bad }, empty, now), null);
  assert.equal(reviewed({ ...scope, network: "devnet" }, "swap", result, empty, now), null);
});

test("a return expires and can never select a new vault, wallet, network or squadron", () => {
  const outcome = reviewed(scope, "swap", { status: "submitted", index }, empty, now)!;
  for (const change of [
    { network: "devnet" as const }, { multisig: "other" }, { signer: "other" },
    { vault: { ...scope.vault, index: 2 } }, { vault: { ...scope.vault, address: "other" } },
  ]) assert.deepEqual(followUps({ ...scope, ...change }, clean, outcome, now), []);
  assert.equal(matches(outcome, scope, clean, now + REMEMBER_MS - 1), true);
  for (const when of [now - 1, now + REMEMBER_MS, NaN, Infinity])
    assert.deepEqual(followUps(scope, clean, outcome, when), []);
});

for (const kind of ["payment", "swap"] as const) {
  test(`${kind} status stays unconfirmed until the original signature check, even at the same index`, () => {
    const result = { status: "pending" as const, index };
    const outcome = reviewed(scope, kind, result, saved, now)!;
    assert.equal(reviewed(scope, kind, result, empty, now), null);
    assert.equal(reviewed(scope, kind, { ...result, index: "1" }, saved, now), null);
    const routes = { payment: "/s/current/import", swap: "/s/current/swap" };
    const matching = followUps(scope, { ...clean, [kind]: saved }, outcome, now);
    assert.equal(matching.length, 1);
    assert.equal(matching[0]!.state, "pending");
    assert.equal(matching[0]!.href, routes[kind] + "?vault=1");
    for (const change of [{ signature: "other" }, { index: "1" }, { lastValidBlockHeight: 124 }]) {
      const replacement = { ...saved, receipt: { ...saved.receipt, ...change } };
      const actions = followUps(scope, { ...clean, [kind]: replacement }, outcome, now);
      assert.equal(actions[0]!.state, "saved");
      assert.equal(actions[0]!.href, routes[kind]);
      assert.ok(!JSON.stringify(actions).includes(index));
    }
    assert.deepEqual(followUps(scope, clean, outcome, now), []);
  });
}

test("unbound and unreadable device records never supply a site, signature, proposal number or vault", () => {
  const both = followUps(scope, { payment: saved, swap: saved }, null, now);
  assert.deepEqual(both.map(i => i.href), ["/s/current/import", "/s/current/swap"]);
  assert.ok(!JSON.stringify(both).includes("local"));
  assert.deepEqual(followUps({ ...scope, network: "devnet" }, { payment: saved, swap: saved }, null, now), []);
  const broken = followUps(scope, { payment: { kind: "invalid" }, swap: { kind: "unavailable" } }, null, now);
  assert.deepEqual(broken.map(i => i.href), ["/s/current/proposals"]);
});
