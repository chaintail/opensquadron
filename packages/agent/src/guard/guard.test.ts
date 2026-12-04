/**
 * The proposal-only guard wiring. Transactions are built with the independent program client
 * (@sqds/multisig) and web3.js; the agent key is generated in the test and exists only here.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { PreparedTx, PreparedTxPurpose, SignIntent } from "@opensquadron/contracts";
import { isTxRefusedError, sha256Hex, squadsInstructionName, SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { guardRefusal, runStatusForSigningError } from "../index.ts";
import { AgentSignatureError, signProposalOnly, verifyAgentSignature } from "../server.ts";
import type { AgentSigner } from "../server.ts";

const BLOCKHASH = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA";
const CREATE_KEY = Keypair.generate().publicKey;
const MULTISIG = multisig.getMultisigPda({ createKey: CREATE_KEY })[0];
const VAULT = multisig.getVaultPda({ multisigPda: MULTISIG, index: 0 })[0];
const INDEX = 3n;

function testSigner(): AgentSigner & { calls: number } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  const address = new PublicKey(Buffer.from(x, "base64url")).toBase58();
  return {
    address,
    calls: 0,
    async sign(message) {
      this.calls++;
      return edSign(null, message, privateKey);
    },
  };
}

function prepared(payer: PublicKey, purpose: PreparedTxPurpose, instructions: TransactionInstruction[]): PreparedTx {
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  return {
    txB64: Buffer.from(tx.serialize()).toString("base64"),
    purpose,
    multisig: MULTISIG.toBase58(),
    transactionIndex: INDEX.toString(),
    feePayer: payer.toBase58(),
    requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map((k) => k.toBase58()),
    squadsInstructions: instructions
      .filter((ix) => ix.programId.toBase58() === SQUADS_PROGRAM_ID)
      .map((ix) => squadsInstructionName(ix.data) ?? "unknown"),
    preludePrograms: [],
    computeUnitLimit: 0,
    lastValidBlockHeight: 1000,
  };
}

function transfer(): TransactionMessage {
  return new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [SystemProgram.transfer({ fromPubkey: VAULT, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000 })],
  });
}

/** The proposal the agent chose: a vault transaction at INDEX in MULTISIG, vault 0, carrying `inner`. */
function shown(inner: TransactionMessage, multisigAddress = MULTISIG.toBase58()): SignIntent {
  const payload = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message: inner, addressLookupTableAccounts: [], vaultPda: VAULT });
  return { action: "vault.create", multisig: multisigAddress, vaultIndex: 0, transactionIndex: INDEX.toString(), payloadHash: sha256Hex(Uint8Array.from(payload)) };
}

function proposalTx(agent: PublicKey, inner: TransactionMessage = transfer()): PreparedTx {
  return prepared(agent, "proposal.create", [
    multisig.instructions.vaultTransactionCreate({
      multisigPda: MULTISIG, transactionIndex: INDEX, creator: agent, rentPayer: agent,
      vaultIndex: 0, ephemeralSigners: 0, transactionMessage: inner, memo: "agent:run-1",
    }),
    multisig.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: agent, rentPayer: agent }),
  ]);
}

function forgedVote(agent: PublicKey, purpose: PreparedTxPurpose): PreparedTx {
  return prepared(agent, purpose, [multisig.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent })]);
}

function configCreate(agent: PublicKey): PreparedTx {
  return prepared(agent, "proposal.create", [
    multisig.instructions.configTransactionCreate({
      multisigPda: MULTISIG, transactionIndex: INDEX, creator: agent, rentPayer: agent,
      actions: [{ __kind: "AddMember", newMember: { key: Keypair.generate().publicKey, permissions: multisig.types.Permissions.all() } }],
    }),
    multisig.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: agent, rentPayer: agent }),
  ]);
}

async function refusalOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(isTxRefusedError(e), `expected a guard refusal, got ${String(e)}`);
    return e.refusal.code;
  }
  assert.fail("expected a refusal");
}

test("a proposal create is signed over exactly the checked bytes", async () => {
  const signer = testSigner();
  const agent = new PublicKey(signer.address);
  const inner = transfer();
  const p = proposalTx(agent, inner);
  const out = await signProposalOnly(p, signer, shown(inner));
  assert.equal(signer.calls, 1);
  const tx = VersionedTransaction.deserialize(Buffer.from(out.txB64, "base64"));
  const unsigned = VersionedTransaction.deserialize(Buffer.from(p.txB64, "base64"));
  assert.deepEqual(Buffer.from(tx.message.serialize()), Buffer.from(unsigned.message.serialize()));
  assert.equal(tx.signatures.length, 1);
  assert.ok(verifyAgentSignature(signer.address, tx.message.serialize(), tx.signatures[0]!));
  assert.equal(out.signature.length > 80, true);
  assert.deepEqual(out.checked.squads.map((s) => s.decoded.name), ["vault_transaction_create", "proposal_create"]);
});

test("a forged vote is refused before the signer is called, whatever purpose it declares", async () => {
  const signer = testSigner();
  const agent = new PublicKey(signer.address);
  for (const purpose of ["proposal.create", "proposal.vote"] as const) {
    assert.equal(await refusalOf(signProposalOnly(forgedVote(agent, purpose), signer, shown(transfer()))), "agentVoteForbidden");
  }
  assert.equal(signer.calls, 0);
});

test("a config create is refused before the signer is called", async () => {
  const signer = testSigner();
  assert.equal(await refusalOf(signProposalOnly(configCreate(new PublicKey(signer.address)), signer, shown(transfer()))), "agentConfigForbidden");
  assert.equal(signer.calls, 0);
});

test("an execute and a foreign program are refused before the signer is called", async () => {
  const signer = testSigner();
  const agent = new PublicKey(signer.address);
  const [transaction] = multisig.getTransactionPda({ multisigPda: MULTISIG, index: INDEX });
  const [proposal] = multisig.getProposalPda({ multisigPda: MULTISIG, transactionIndex: INDEX });
  const execute = multisig.generated.createVaultTransactionExecuteInstruction({ multisig: MULTISIG, proposal, transaction, member: agent });
  assert.equal(await refusalOf(signProposalOnly(prepared(agent, "proposal.execute", [execute]), signer, shown(transfer()))), "agentExecuteForbidden");
  const drain = SystemProgram.transfer({ fromPubkey: agent, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  assert.equal(await refusalOf(signProposalOnly(prepared(agent, "proposal.create", [drain]), signer, shown(transfer()))), "agentInstructionForbidden");
  assert.equal(signer.calls, 0);
});

test("a proposal for another fee payer or another squadron is refused before signing", async () => {
  const signer = testSigner();
  const someoneElse = Keypair.generate().publicKey;
  const inner = transfer();
  assert.equal(await refusalOf(signProposalOnly(proposalTx(someoneElse, inner), signer, shown(inner))), "wrongFeePayer");
  const other = Keypair.generate().publicKey.toBase58();
  assert.equal(await refusalOf(signProposalOnly(proposalTx(new PublicKey(signer.address), inner), signer, shown(inner, other))), "wrongMultisig");
  assert.equal(signer.calls, 0);
});

test("a signature that does not verify for the agent address is not placed", async () => {
  const signer = testSigner();
  const liar: AgentSigner = { address: signer.address, sign: async () => new Uint8Array(64).fill(7) };
  const inner = transfer();
  await assert.rejects(signProposalOnly(proposalTx(new PublicKey(signer.address), inner), liar, shown(inner)), AgentSignatureError);
});

test("a guard refusal reads as refused-by-guard in a run", async () => {
  const signer = testSigner();
  let error: unknown;
  try {
    await signProposalOnly(forgedVote(new PublicKey(signer.address), "proposal.create"), signer, shown(transfer()));
  } catch (e) {
    error = e;
  }
  assert.equal(runStatusForSigningError(error), "refused-by-guard");
  assert.equal(guardRefusal(error)?.code, "agentVoteForbidden");
  assert.equal(runStatusForSigningError(new Error("network")), "error");
  assert.equal(guardRefusal(new Error("network")), null);
});
