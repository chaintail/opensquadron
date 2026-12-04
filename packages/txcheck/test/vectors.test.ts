/**
 * Parity with the committed golden vectors (F-03), which an independent client generated.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PreparedTx, PreparedTxPurpose, SignIntent, VerifyOptions } from "@opensquadron/contracts";
import {
  SQUADS_DISCRIMINATORS,
  decodeTransactionAccount,
  decodeTransactionBuffer,
  decodeVaultMessage,
  encodeVaultMessage,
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

/** The vault transaction account vectors and the compact message each one stores. */
const ACCOUNT_MESSAGE: Record<string, string> = {
  vault_transaction_transfer_no_lookup: "transfer_no_lookup",
  vault_transaction_one_lookup_program_loaded: "one_lookup_program_loaded",
  vault_transaction_two_lookups_mixed: "two_lookups_mixed",
  vault_transaction_ephemeral_signer: "ephemeral_signer",
  vault_transaction_empty_message: "empty_message",
};
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const compactOf = (messageCase: string) => fromHex(vectors("message.json").cases.find((c) => c.name === messageCase)!.expected.compactHex);
const accountCase = (name: string) => vectors("accounts.json").cases.find((c) => c.name === name)!;

test("transaction and buffer account vectors decode to the expected fields; a stored vault message re-encodes to its compact vector", () => {
  let n = 0;
  for (const c of vectors("accounts.json").cases) {
    const data = fromHex(c.input.dataHex);
    const e = c.expected;
    if (c.input.accountType === "VaultTransaction") {
      const a = decodeTransactionAccount(data);
      assert.equal(a.kind, "vault", c.name);
      if (a.kind !== "vault") continue;
      assert.equal(a.multisig, e.multisig, c.name);
      assert.equal(a.index.toString(), String(e.index), c.name);
      assert.equal(a.vaultIndex, e.vaultIndex, c.name);
      assert.equal(a.ephemeralSigners, e.ephemeralSignerBumps.length, c.name);
      // the payload a vote binds is the compact message the create carried
      assert.equal(toHex(encodeVaultMessage(a.message)), toHex(compactOf(ACCOUNT_MESSAGE[c.name]!)), c.name);
      assert.equal(toHex(a.payload), toHex(compactOf(ACCOUNT_MESSAGE[c.name]!)), c.name);
      n++;
    } else if (c.input.accountType === "ConfigTransaction") {
      const a = decodeTransactionAccount(data);
      assert.equal(a.kind, "config", c.name);
      if (a.kind !== "config") continue;
      assert.equal(a.multisig, e.multisig, c.name);
      assert.equal(a.index.toString(), String(e.index), c.name);
      assert.equal(a.actions.length, e.actions.length, c.name);
      assert.deepEqual(a.actions.map((x) => x.op), e.actions.map((x: { __kind?: string; kind?: string; op?: string }) => x.__kind ?? x.kind ?? x.op), c.name);
      // the stored actions are the Borsh Vec<ConfigAction>: what follows discriminator, multisig, creator, index and bump
      assert.equal(toHex(a.payload), toHex(data.subarray(8 + 32 + 32 + 8 + 1)), c.name);
      n++;
    } else if (c.input.accountType === "TransactionBuffer") {
      const b = decodeTransactionBuffer(data);
      assert.equal(b.multisig, e.multisig, c.name);
      assert.equal(b.creator, e.creator, c.name);
      assert.equal(b.bufferIndex, e.bufferIndex, c.name);
      assert.equal(b.vaultIndex, e.vaultIndex, c.name);
      assert.equal(b.finalBufferSize, e.finalBufferSize, c.name);
      n++;
    }
  }
  assert.equal(n, 5 + 8 + 1);
});

test("verifyPrepared accepts the transaction vectors for their signer and the intent they were built for", () => {
  // API change: each vector is checked against the intent it carries out; votes and executes against
  // the transaction account vector at their multisig and index, with the compact message vector's hash
  const shownAccount: Record<string, string> = {
    approve_legacy: "vault_transaction_transfer_no_lookup",
    execute_v0_0_tables: "vault_transaction_transfer_no_lookup",
    execute_v0_1_tables: "vault_transaction_one_lookup_program_loaded",
    execute_v0_2_tables: "vault_transaction_two_lookups_mixed",
    execute_v0_0_tables_ephemeral: "vault_transaction_ephemeral_signer",
  };
  let n = 0;
  for (const c of vectors("tx.json").cases) {
    const purpose: PreparedTxPurpose = c.name.startsWith("approve") ? "proposal.vote" : c.name.startsWith("execute") ? "proposal.execute" : "squadron.create";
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
    let intent: SignIntent;
    let options: VerifyOptions = {};
    if (purpose === "squadron.create") {
      const data = fromHex(c.input.instructions[0].dataHex);
      assert.equal(data[data.length - 1], 0, "no memo");
      intent = { action: "squadron.create", multisig: prepared.multisig, vaultIndex: null, transactionIndex: null, payloadHash: sha(data.subarray(8, data.length - 1)) };
    } else {
      const account = accountCase(shownAccount[c.name]!);
      if (c.input.vaultTransactionDataHex !== undefined) assert.equal(c.input.vaultTransactionDataHex, account.input.dataHex, c.name);
      options = { transactionAccount: fromHex(account.input.dataHex) };
      intent = {
        action: purpose === "proposal.vote" ? "approve" : "execute",
        multisig: prepared.multisig,
        vaultIndex: account.expected.vaultIndex,
        transactionIndex: c.input.transactionIndex,
        payloadHash: sha(compactOf(ACCOUNT_MESSAGE[shownAccount[c.name]!]!)),
      };
    }
    const r = verifyPrepared(prepared, signer, intent, options);
    assert.ok(r.ok, `${c.name}: ${r.ok ? "" : JSON.stringify(r.refusal)}`);
    n++;
  }
  assert.equal(n, 6);
});
