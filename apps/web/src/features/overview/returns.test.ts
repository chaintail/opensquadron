import assert from "node:assert/strict";
import test from "node:test";
import { multisigPda } from "@opensquadron/txcheck";
import { FOUNDER, SECOND, THIRD } from "../create/e2e/constants.ts";
import { recoveryKey } from "../create/receipt.ts";
import { submissionKey } from "../send/receipt.ts";
import { pendingKey } from "../swap/submission.ts";
import { creationMatches, returnIndex, returnKeys } from "./returns.ts";

const squad = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const wallet = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

test("return keys match their recovery screens, including the exact network spelling", () => {
  assert.deepEqual(returnKeys("mainnet-beta", squad, wallet, true), {
    send: submissionKey("Mainnet", squad), swap: pendingKey(squad, wallet),
    create: recoveryKey({ network: "mainnet-beta", creator: wallet }),
  });
  assert.deepEqual(returnKeys("devnet", squad, wallet, true), {
    send: submissionKey("Devnet", squad), swap: undefined,
    create: recoveryKey({ network: "devnet", creator: wallet }),
  });
});

test("invalid address, network, missing wallet or missing swap panel cannot open unrelated records", () => {
  assert.deepEqual(returnKeys("mainnet-beta", squad + "/send", wallet, true), {});
  assert.deepEqual(returnKeys("other" as "devnet", squad, wallet, true), {});
  for (const creator of [null, "", wallet + "?watch=1"]) {
    const keys = returnKeys("mainnet-beta", squad, creator, true);
    assert.equal(keys.swap, undefined);
    assert.equal(keys.create, undefined);
    assert.equal(keys.send, submissionKey("Mainnet", squad));
  }
  assert.equal(returnKeys("mainnet-beta", squad, wallet, false).swap, undefined);
});

test("no browser storage means no shortcut", () => {
  assert.equal(returnIndex({ key: submissionKey("Mainnet", squad), kind: "send" }), null);
  assert.equal(returnIndex({ key: pendingKey(squad, wallet), kind: "swap" }), null);
  assert.equal(creationMatches("devnet", FOUNDER, multisigPda(SECOND)), false);
});

for (const network of ["mainnet-beta", "devnet"] as const) {
  test(`only the correct wallet, network and derived address can review creation on ${network}`, () => {
    const ticket = {
      network, creator: FOUNDER, multisig: multisigPda(SECOND), createKey: SECOND,
      signature: "1".repeat(63) + "2", lastValidBlockHeight: 200, slot: 10, label: "Private",
    };
    const key = returnKeys(network, ticket.multisig, FOUNDER, false).create;
    assert.equal(key, recoveryKey(ticket));
    const source = { getItem: (k: string) => k === key ? JSON.stringify(ticket) : null };
    assert.equal(creationMatches(network, FOUNDER, ticket.multisig, source), true);
    assert.equal(creationMatches(network, FOUNDER, squad, source), false);
    assert.equal(creationMatches(network, THIRD, ticket.multisig, source), false);
    assert.equal(creationMatches(network, FOUNDER, ticket.multisig, { getItem() { throw new Error(); } }), false);
    const other = network === "devnet" ? "mainnet-beta" : "devnet";
    for (const change of [
      { creator: THIRD }, { network: other }, { createKey: THIRD }, { multisig: squad },
      { slot: 0 }, { lastValidBlockHeight: 1.5 }, { signature: "1".repeat(64) }, { label: "bad\u202e" },
    ]) {
      const raw = JSON.stringify({ ...ticket, ...change });
      assert.equal(creationMatches(network, FOUNDER, ticket.multisig, { getItem: () => raw }), false);
    }
  });
}
