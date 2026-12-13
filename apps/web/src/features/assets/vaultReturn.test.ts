import { test } from "node:test";
import assert from "node:assert/strict";
import { vaultReturn } from "./vaultReturn.ts";

const vaults = [{ index: 0, address: "zero" }, { index: 7, address: "seven" }];
const scope = "mainnet/treasury/member";

function history() {
  return {
    state: { osPrev: "/here", unrelated: true } as Record<string, unknown>,
    replaceState(state: unknown) { this.state = structuredClone(state) as typeof this.state; },
  };
}

test("Back restores the exact source while the entry holds only an opaque handle", () => {
  const entry = history();
  const read = () => vaultReturn(entry, "osBookVault", scope, vaults);
  assert.equal(read().selected, undefined);
  assert.ok(read().remember(7));
  const first = entry.state;
  assert.equal(first.osPrev, "/here");
  assert.equal(first.unrelated, true);
  assert.match(String(first.osBookVault), /^[0-9a-f-]{36}$/);
  assert.doesNotMatch(JSON.stringify(first), /treasury|member|seven/);
  assert.ok(read().remember(0));
  assert.equal(read().selected, 0);
  entry.state = first;
  assert.equal(read().selected, 7);
  assert.equal(vaultReturn(entry, "osOverviewVault", scope, vaults).selected, undefined);
  assert.equal(vaultReturn(history(), "osBookVault", scope, vaults).selected, undefined);
});

test("wrong wallet, treasury, network, expired handle or missing address never selects vault zero", () => {
  const entry = history();
  const read = (owner = scope, choices = vaults) => vaultReturn(entry, "osOverviewVault", owner, choices);
  assert.ok(read().remember(7));
  for (const other of ["devnet/treasury/member", "mainnet/other/member", "mainnet/treasury/signer"]) {
    assert.equal(read(other).selected, null);
  }
  assert.equal(read(scope, vaults.slice(0, 1)).selected, null);
  assert.equal(read(scope, [{ index: 7, address: "changed" }]).selected, null);
  assert.equal(read().remember(1), false);
  assert.equal(read().selected, 7);
  entry.state.osOverviewVault = "expired";
  assert.equal(read().selected, null);
  assert.ok(read().remember("all"));
  assert.equal(read().selected, "all");
  assert.equal(read(scope, vaults.slice(0, 1)).selected, "all");
});

test("a rejected history write cannot fabricate a new pin", () => {
  const entry = history();
  entry.replaceState = () => { throw Error("blocked"); };
  assert.equal(vaultReturn(entry, "osBookVault", scope, vaults).remember(7), false);
  assert.deepEqual(entry.state, { osPrev: "/here", unrelated: true });
});
