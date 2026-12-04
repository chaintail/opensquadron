/**
 * Parity with the committed golden vectors (F-03), which an independent client generated.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PreparedTx, PreparedTxPurpose } from "@opensquadron/contracts";
import {
  SQUADS_DISCRIMINATORS,
  decodeVaultMessage,
  ephemeralSignerPda,
  multisigPda,
  parseTransaction,
  programConfigPda,
  proposalPda,
  transactionBufferPda,
  transactionPda,
  vaultPda,
  verifyPrepared,
} from "../src/index.ts";
import { encodeTransaction } from "../src/wire.ts";

const require = createRequire(import.meta.url);
function vectors(file: string): { cases: { name: string; input: any; expected: any }[] } {
  return JSON.parse(readFileSync(require.resolve(`@opensquadron/vectors/out/squads/${file}`), "utf8"));
}
const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("every discriminator is sha256('global:<name>')[0..8]", () => {
  for (const [name, d] of Object.entries(SQUADS_DISCRIMINATORS)) {
    assert.equal(createHash("sha256").update(`global:${name}`).digest("hex").slice(0, 16), d, name);
  }
});

test("discriminators match the instruction vectors", () => {
  let n = 0;
  for (const c of vectors("ix.json").cases) {
    if (c.expected.programId !== "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf") continue;
    assert.ok(Object.values(SQUADS_DISCRIMINATORS).includes(c.expected.dataHex.slice(0, 16)), c.name);
    n++;
  }
  assert.ok(n > 40);
});

test("PDA derivation matches the PDA vectors", () => {
  let n = 0;
  for (const c of vectors("pda.json").cases) {
    if (c.input.programId !== "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf") continue;
    const p = c.input.parameters;
    let got: string | null = null;
    switch (c.input.derivation) {
      case "getProgramConfigPda": got = programConfigPda(); break;
      case "getMultisigPda": got = multisigPda(p.createKey); break;
      case "getVaultPda": got = vaultPda(p.multisigPda, p.index); break;
      case "getEphemeralSignerPda": got = ephemeralSignerPda(p.transactionPda, p.ephemeralSignerIndex); break;
      case "getTransactionPda": got = transactionPda(p.multisigPda, BigInt(p.index)); break;
      case "getProposalPda": got = proposalPda(p.multisigPda, BigInt(p.transactionIndex)); break;
      case "PublicKey.findProgramAddressSync": got = transactionBufferPda(p.multisig, p.creator, p.bufferIndex); break;
    }
    if (got === null) continue;
    assert.equal(got, c.expected.address, c.name);
    n++;
  }
  assert.ok(n >= 16, `${n} PDA cases`);
});

test("every transaction vector decodes and re-encodes byte for byte", () => {
  for (const c of vectors("tx.json").cases) {
    const bytes = fromHex(c.expected.wireHex);
    const parsed = parseTransaction(bytes);
    assert.equal(toHex(parsed.messageBytes), c.expected.messageHex, c.name);
    assert.equal(toHex(encodeTransaction(parsed.signatures, parsed.message)), c.expected.wireHex, c.name);
    assert.equal(parsed.message.version === 0 ? "v0" : "legacy", c.expected.version === 0 ? "v0" : c.expected.version, c.name);
  }
});

test("every compact vault message vector decodes to the expected fields", () => {
  for (const c of vectors("message.json").cases) {
    const m = decodeVaultMessage(fromHex(c.expected.compactHex), 0);
    const e = c.expected.message;
    assert.equal(m.numSigners, e.numSigners, c.name);
    assert.equal(m.numWritableSigners, e.numWritableSigners, c.name);
    assert.equal(m.numWritableNonSigners, e.numWritableNonSigners, c.name);
    assert.deepEqual(m.accountKeys, e.accountKeys, c.name);
    assert.deepEqual(
      m.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: ix.accountIndexes, data: Array.from(ix.data) })),
      e.instructions.map((ix: any) => ({ programIdIndex: ix.programIdIndex, accountIndexes: ix.accountIndexes, data: ix.data })),
      c.name,
    );
    assert.equal(m.addressTableLookups.length, e.addressTableLookups.length, c.name);
  }
});

test("verifyPrepared accepts the transaction vectors for their signer", () => {
  const purposeOf = (name: string): PreparedTxPurpose =>
    name.startsWith("approve") ? "proposal.vote" : name.startsWith("execute") ? "proposal.execute" : "squadron.create";
  for (const c of vectors("tx.json").cases) {
    const purpose = purposeOf(c.name);
    const signer = purpose === "squadron.create" ? c.input.creator : c.input.member;
    const prepared: PreparedTx = {
      txB64: Buffer.from(fromHex(c.expected.wireHex)).toString("base64"),
      purpose,
      multisig: purpose === "squadron.create" ? c.input.multisigPda : c.input.multisig,
      feePayer: signer,
      requiredSigners: c.expected.requiredSigners,
      squadsInstructions: [purpose === "proposal.vote" ? "proposal_approve" : purpose === "proposal.execute" ? "vault_transaction_execute" : "multisig_create_v2"],
      preludePrograms: [],
      computeUnitLimit: 0,
      lastValidBlockHeight: 1,
    };
    if (c.input.transactionIndex !== undefined) prepared.transactionIndex = c.input.transactionIndex;
    const r = verifyPrepared(prepared, signer, { expect: { multisig: prepared.multisig } });
    assert.ok(r.ok, `${c.name}: ${r.ok ? "" : JSON.stringify(r.refusal)}`);
  }
});
