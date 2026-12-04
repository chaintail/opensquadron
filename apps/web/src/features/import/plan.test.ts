import assert from "node:assert/strict";
import { test } from "node:test";
import "./runtime.ts";
import { Keypair, MessageV0, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { describe } from "@opensquadron/decode";
import { multisigPda, sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { analyse, ImportStop, PACKET_DATA_SIZE } from "./plan.ts";
import { transferMessage } from "./check/transfer.ts";

const CREATE_KEY = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const MULTISIG = multisigPda(CREATE_KEY);
const VAULT = vaultPda(MULTISIG, 0);
const TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

test("a SOL transfer from the vault decodes through the wording table", () => {
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 1_500_000_000n }), MULTISIG, 0);
  assert.equal(a.vault, VAULT);
  assert.equal(a.actions.length, 1);
  assert.equal(a.flags.length, 0);
  assert.equal(describe(a.actions[0]!).title, "Send 1.5 SOL to 7xKX...gAsU");
  assert.equal(a.payloadHash, sha256Hex(a.message));
});

test("the same transfer as legacy and as v0 stores the same message", () => {
  const legacy = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, version: "legacy" }), MULTISIG, 0);
  const v0 = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, version: "v0" }), MULTISIG, 0);
  assert.equal(legacy.payloadHash, v0.payloadHash);
});

test("compute budget instructions are left out and counted", () => {
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, computeBudget: true }), MULTISIG, 0);
  assert.equal(a.leftOut, 2);
  assert.equal(a.instructions.length, 1);
  const plain = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n }), MULTISIG, 0);
  assert.equal(a.payloadHash, plain.payloadHash);
});

test("another fee payer that runs nothing is dropped; the vault pays inside the proposal", () => {
  const other = Keypair.generate().publicKey.toBase58();
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, payer: other }), MULTISIG, 0);
  assert.equal(a.payloadHash, analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n }), MULTISIG, 0).payloadHash);
});

test("a signer other than the vault stops the import and names the key", () => {
  const other = Keypair.generate().publicKey;
  const message = transferMessage({ vault: other.toBase58(), to: TO, lamports: 5n });
  assert.throws(() => analyse(message, MULTISIG, 0), (e: unknown) => e instanceof ImportStop && e.code === "outsideSigner" && e.key === other.toBase58());
});

test("a message of compute budget instructions only has nothing to run", () => {
  const message = transferMessage({ vault: VAULT, to: TO, lamports: 5n, computeBudget: true, omitTransfer: true });
  assert.throws(() => analyse(message, MULTISIG, 0), (e: unknown) => e instanceof ImportStop && e.code === "nothingToRun");
});

test("lookup tables stop the import", () => {
  const m = transferMessage({ vault: VAULT, to: TO, lamports: 5n, version: "v0" }) as MessageV0;
  const withTable = new MessageV0({
    header: m.header,
    staticAccountKeys: m.staticAccountKeys,
    recentBlockhash: m.recentBlockhash,
    compiledInstructions: m.compiledInstructions,
    addressTableLookups: [{ accountKey: new PublicKey(TO), writableIndexes: [0], readonlyIndexes: [] }],
  });
  assert.throws(() => analyse(withTable, MULTISIG, 0), (e: unknown) => e instanceof ImportStop && e.code === "lookupTables");
});

test("an instruction no decoder knows is shown raw and flagged", () => {
  const unknown = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [{ pubkey: new PublicKey(TO), isSigner: false, isWritable: true }], data: Buffer.from([9, 9]) });
  const a = analyse(transferMessage({ vault: VAULT, to: TO, lamports: 5n, extra: [unknown] }), MULTISIG, 0);
  assert.equal(a.actions.length, 2);
  assert.equal(a.actions[1]!.kind, "unknown");
  assert.equal(a.flags.some((f) => f.code === "UNKNOWN_PROGRAM"), true);
});

test("the packet limit is the Solana one", () => {
  assert.equal(PACKET_DATA_SIZE, 1232);
});
