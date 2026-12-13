import assert from "node:assert/strict";
import test from "node:test";
import { submissionKey } from "../send/receipt.ts";
import { pendingKey } from "../swap/submission.ts";
import { returnIndex, returnKeys } from "./returns.ts";

const squad = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const wallet = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

test("return keys match their recovery screens, including the exact network spelling", () => {
  assert.deepEqual(returnKeys("mainnet-beta", squad, wallet, true), {
    send: submissionKey("Mainnet", squad), swap: pendingKey(squad, wallet),
  });
  assert.deepEqual(returnKeys("devnet", squad, wallet, true), {
    send: submissionKey("Devnet", squad), swap: undefined,
  });
});

test("invalid address, network, missing wallet or missing swap panel cannot open unrelated records", () => {
  assert.deepEqual(returnKeys("mainnet-beta", squad + "/send", wallet, true), {});
  assert.deepEqual(returnKeys("other" as "devnet", squad, wallet, true), {});
  for (const creator of [null, "", wallet + "?watch=1"]) {
    const keys = returnKeys("mainnet-beta", squad, creator, true);
    assert.equal(keys.swap, undefined);
    assert.equal(keys.send, submissionKey("Mainnet", squad));
  }
  assert.equal(returnKeys("mainnet-beta", squad, wallet, false).swap, undefined);
});

test("no browser storage means no shortcut", () => {
  assert.equal(returnIndex({ key: submissionKey("Mainnet", squad), kind: "send" }), null);
  assert.equal(returnIndex({ key: pendingKey(squad, wallet), kind: "swap" }), null);
});
