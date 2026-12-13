import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemProgram, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { vaultPda } from "@opensquadron/txcheck";
import { MULTISIG, RECIPIENT, TREASURER } from "../send/check/constants.ts";
import { toBase58, toBase64, transferBytes, transferMessage } from "./check/transfer.ts";
import { checkRequest, grantCurrent, requestsSwap } from "./request.ts";
import { packet } from "../swap/e2e/siteFixture.ts";

const network = "mainnet-beta";
const vault = vaultPda(MULTISIG, 1);
const transfer = { vault, to: RECIPIENT, lamports: 1_000_000_001n };
const request = { multisig: MULTISIG, vaultIndex: 1, vaultAddress: vault, origin: "https://payments.example:8443", transaction: toBase64(transferBytes(transfer)) };

test("only the exact HTTPS origin and a locally derived Mainnet vault may request review", () => {
  assert.ok(checkRequest(request, network).ok);
  for (const origin of ["http://payments.example", "https://payments.example/", "https://member@payments.example",
    "https://payments.example?alias=1", "https://payments.example:443", " https://payments.example", "null", "data:,example"]) {
    assert.equal(checkRequest({ ...request, origin }, network).ok, false);
  }
  assert.equal(checkRequest(request, "devnet").ok, false);
  for (const vaultIndex of [0, 256, -1, 1.1, NaN]) assert.equal(checkRequest({ ...request, vaultIndex }, network).ok, false);
  for (const multisig of ["", "not-an-address", RECIPIENT]) assert.equal(checkRequest({ ...request, multisig }, network).ok, false);
  assert.equal(checkRequest({ ...request, vaultAddress: TREASURER }, network).ok, false);
});

test("a site cannot import bare messages, signatures, noncanonical encoding or an outside signer", () => {
  const signed = VersionedTransaction.deserialize(transferBytes(transfer));
  signed.signatures[0]![5] = 1;
  const outside = SystemProgram.transfer({ fromPubkey: new PublicKey(TREASURER), toPubkey: new PublicKey(RECIPIENT), lamports: 1n });
  for (const transaction of ["", "AAAA", "A".repeat(5000), request.transaction + "\n", toBase58(transferBytes(transfer)),
    toBase64(transferMessage(transfer).serialize()), toBase64(signed.serialize()), toBase64(transferBytes({ ...transfer, payer: TREASURER })),
    toBase64(transferBytes({ ...transfer, vault: TREASURER })), toBase64(transferBytes({ ...transfer, extra: [outside] }))]) {
    assert.equal(checkRequest({ ...request, transaction }, network).ok, false);
  }
  for (const version of ["v0", "legacy"] as const) {
    const bytes = transferBytes({ ...transfer, version });
    const transaction = toBase64(bytes);
    const result = checkRequest({ ...request, transaction }, network);
    assert.ok(result.ok);
    assert.deepEqual(result.pasted.bytes, bytes);
    if (transaction.endsWith("=")) assert.equal(checkRequest({ ...request, transaction: transaction.replace(/=+$/, "") }, network).ok, false);
  }
});

test("only a complete canonical Jupiter packet goes to the independent swap verifier", async () => {
  const transfer = checkRequest(request, network);
  assert.equal(transfer.ok && requestsSwap(transfer.pasted), false);
  for (const options of [{ routed: true }, { legacy: true }, { reverse: true }, { budget: true }]) {
    const { request, tx } = await packet(options);
    const result = checkRequest(request, network);
    assert.ok(result.ok && requestsSwap(result.pasted));
    tx.signatures[0]![0] = 1;
    assert.equal(checkRequest({ ...request, transaction: toBase64(tx.serialize()) }, network).ok, false);
  }
});

test("an active app grant cannot be recovered from a false or throwing check", () => {
  const grant = { isCurrent: () => true, receivedAt: Date.now(), disconnect: () => {} };
  assert.equal(grantCurrent(grant), true);
  assert.equal(grantCurrent({ ...grant, isCurrent: () => false }), false);
  assert.equal(grantCurrent({ ...grant, isCurrent: () => { throw Error(); } }), false);
  assert.equal(grantCurrent(), true); // standalone Import
});
