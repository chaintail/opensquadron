import assert from "node:assert/strict";
import { test } from "node:test";
import { pendingStorageKey } from "../sign/pending.ts";
import { receiptKey } from "../hedge/engine/receipt.ts";
import { discover, titleOf } from "./recoveries.ts";

const multisig = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const creator = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const scope = { multisig, creator, network: "mainnet-beta" } as const;
const config = "opensquadron.members.pending.v1:mainnet-beta:" + multisig + ":" + creator;
const proposal = receiptKey(multisig);
const setup = receiptKey(multisig, true);
const first = { signature: "1".repeat(63) + "2", index: "18446744073709551615", lastValidBlockHeight: 100 };
const second = { signature: "1".repeat(63) + "3", index: "17", lastValidBlockHeight: 105 };

function withDevice(run: (current: Map<string, string>, legacy: Map<string, string>, reads: string[]) => void) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window");
  const local = new Map<string, string>();
  const tab = new Map<string, string>();
  const reads: string[] = [];
  const storage = (items: Map<string, string>) => ({
    getItem(key: string) { reads.push(key); return items.get(key) ?? null; },
    setItem() { assert.fail("Discovery must not write"); },
    removeItem() { assert.fail("Discovery must not remove"); },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: storage(local), sessionStorage: storage(tab),
  } });
  try { run(local, tab, reads); }
  finally {
    if (prior) Object.defineProperty(globalThis, "window", prior);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("one connected creator on the exact network finds the persisted or original-tab config receipt", () => {
  withDevice((local, tab) => {
    tab.set(config, JSON.stringify(first));
    assert.deepEqual(discover(scope, []).rows, [{ kind: "change", key: config, receipt: first }]);
    local.set(config, JSON.stringify(second));
    assert.deepEqual(discover(scope, []).rows, [{ kind: "change", key: config, receipt: second }]);
    for (const wrong of [{ network: "devnet" as const }, { creator: multisig }, { creator: null }, { multisig: creator }]) {
      assert.deepEqual(discover({ ...scope, ...wrong }, []), { rows: [], issues: [] });
    }
    local.set(config, "{");
    assert.deepEqual(discover(scope, []), { rows: [], issues: ["change"] });
  });
});

test("shared device checks are mainnet-only, and never read signer keys in watch mode", () => {
  withDevice((local, _tab, reads) => {
    const a = { ...first, venue: "jupiter", step: "open" };
    const b = { ...second, venue: "phoenix", step: "register", index: "0" };
    local.set(proposal, JSON.stringify(a));
    local.set(setup, JSON.stringify(b));
    local.set(config, "{");
    local.set(pendingStorageKey(multisig, creator), "[]");
    const rows = discover({ ...scope, creator: null }, ["2", "3"]);
    assert.deepEqual(rows.issues, []);
    assert.deepEqual(rows.rows.map(titleOf), ["Jupiter open", "Phoenix setup"]);
    assert.deepEqual(reads, [proposal, setup]);
    reads.length = 0;
    assert.deepEqual(discover({ ...scope, creator: null, network: "devnet" }, []), { rows: [], issues: [] });
    assert.deepEqual(discover({ ...scope, multisig: "bad" }, []), { rows: [], issues: [] });
    assert.equal(reads.length, 0);
  });
});

test("only the supported Phoenix and Jupiter steps are discoverable under the correct keys", () => {
  withDevice(local => {
    for (const [venue, step, label] of [
      ["phoenix", "open", "Phoenix open"], ["phoenix", "close", "Phoenix close"],
      ["phoenix", "return", "Phoenix margin return"], ["phoenix", "deposit", "Phoenix deposit"],
      ["jupiter", "open", "Jupiter open"], ["jupiter", "close", "Jupiter close"],
    ]) {
      local.set(proposal, JSON.stringify({ ...first, venue, step }));
      assert.deepEqual(discover(scope, []).rows.map(titleOf), [label]);
    }
    for (const patch of [
      { venue: "jupiter", step: "return" }, { venue: "phoenix", step: "register", index: "0" },
      { venue: "phoenix", step: "close", index: "0" }, { venue: "phoenix", step: "close", unknown: "hidden" },
    ]) {
      local.set(proposal, JSON.stringify({ ...first, ...patch }));
      assert.deepEqual(discover(scope, []), { rows: [], issues: ["trade"] });
    }
  });
});

test("a signature cannot simultaneously be recovered as two distinct saved actions", () => {
  withDevice(local => {
    local.set(config, JSON.stringify(first));
    local.set(proposal, JSON.stringify({ ...first, venue: "phoenix", step: "deposit" }));
    assert.deepEqual(discover(scope, []), { rows: [], issues: ["conflict"] });
  });
});
