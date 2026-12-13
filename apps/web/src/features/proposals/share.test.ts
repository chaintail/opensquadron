import assert from "node:assert/strict";
import test from "node:test";
import { MULTISIG as multisig } from "./tests/support.ts";
import { qrMatrix } from "../connect/bridge/qr.ts";
import { proposalLink } from "./share.ts";

const network = "mainnet-beta";
function sample(key = multisig, index = "6") {
  return { network, index, multisig: key, snapshot: { multisig: key }, proposal: { multisig: key, index } };
}

test("proposal shares use only the public route and fit offline QR through u64 max", () => {
  for (const index of ["1", "6", "9007199254740993", "18446744073709551615"]) {
    const link = proposalLink(sample(multisig, index));
    assert.equal(link, "https://app.opensquadron.com/s/" + multisig + "/proposals/" + index);
    const m = qrMatrix(link!);
    assert.ok(m.length <= 57 && m.length > 21 && m.every(row => row.length === m.length));
  }
});

test("proposal share refuses mismatches between the route, squadron and actual proposal", () => {
  const target = sample();
  assert.equal(proposalLink({ ...target, proposal: { multisig, index: "7" } }), null);
  assert.equal(proposalLink({ ...target, proposal: { multisig: "other", index: "6" } }), null);
  assert.equal(proposalLink({ ...target, snapshot: { multisig: "other" } }), null);
  assert.equal(proposalLink({ ...target, network: "devnet" }), null);
});

test("a public share never carries a requested verb, non-canonical address, query or fragment", () => {
  for (const n of ["", "0", "01", "-3", "+1", "1 ", "1\n", "1.0", "18446744073709551616", "1?address=0", "1#payload", "6/sign/approve", "%31"])
    assert.equal(proposalLink(sample(multisig, n)), null, n);
  for (const k of ["", "1".repeat(31), "a".repeat(32), "1".repeat(33), multisig + "/", multisig + "#", "0".repeat(44)])
    assert.equal(proposalLink(sample(k)), null, k);
});
