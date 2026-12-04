/**
 * The draft tool: the vault message the agent compiles equals the Squads SDK encoding, and each prepared
 * transaction gets the agent's own `SignIntent`, which `signProposalOnly` accepts for the proposal the agent
 * chose and refuses for anything else.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { test } from "node:test";
import {
  AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { AccountInfo, InnerPlan, Ix, PreparedTx, PreparedTxPurpose, Rpc } from "@opensquadron/contracts";
import type { AgentRunOption } from "@opensquadron/contracts/agentic";
import { isTxRefusedError, squadsInstructionName, SQUADS_PROGRAM_ID, transactionBufferPda } from "@opensquadron/txcheck";
import { verifyAgentSignature } from "../guard/server.ts";
import type { AgentSigner } from "../guard/server.ts";
import { vaultMessageBytes } from "./index.ts";
import { draftProposal, readLookupTables, signDraftStep } from "./server.ts";

const BLOCKHASH = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA";
const MULTISIG = multisig.getMultisigPda({ createKey: Keypair.generate().publicKey })[0];
const VAULT = multisig.getVaultPda({ multisigPda: MULTISIG, index: 0 })[0];
const INDEX = 8n;
const TABLE = Keypair.generate().publicKey;

function signer(): AgentSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  return { address: new PublicKey(Buffer.from(x, "base64url")).toBase58(), sign: async (m) => edSign(null, m, privateKey) };
}

function ix(i: TransactionInstruction): Ix {
  return { programId: i.programId.toBase58(), dataB64: i.data.toString("base64"), keys: i.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })) };
}

function web3(i: Ix): TransactionInstruction {
  return new TransactionInstruction({ programId: new PublicKey(i.programId), data: Buffer.from(i.dataB64, "base64"),
    keys: i.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })) });
}

const recipients = Array.from({ length: 3 }, () => Keypair.generate().publicKey);
const extraProgram = Keypair.generate().publicKey;

/** A plan with three transfers and a call to a program with read-only keys, optionally naming a table. */
function plan(lamports = 1_000_000, tables: string[] = []): InnerPlan {
  const transfers = recipients.map((to) => SystemProgram.transfer({ fromPubkey: VAULT, toPubkey: to, lamports }));
  const call = new TransactionInstruction({ programId: extraProgram, data: Buffer.from([1, 2, 3]),
    keys: [{ pubkey: recipients[0]!, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }] });
  return { vaultIndex: 0, instructions: [...transfers, call].map(ix), lookupTables: tables, ephemeralSigners: 0, actions: [] };
}

function tableAccount(): AddressLookupTableAccount {
  return new AddressLookupTableAccount({ key: TABLE, state: {
    deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined,
    addresses: [recipients[1]!, extraProgram, recipients[2]!, SystemProgram.programId],
  } });
}

/** The on-chain bytes of the lookup table: a 56-byte header, then the addresses. */
function tableBytes(t: AddressLookupTableAccount): string {
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(2n ** 64n - 1n, 4);
  return Buffer.concat([header, ...t.state.addresses.map((a) => a.toBuffer())]).toString("base64");
}

function rpc(accounts: Record<string, AccountInfo> = {}): Rpc {
  return {
    endpoint: "http://127.0.0.1:8899",
    async readVerified(addresses: string[]) {
      return { accounts: addresses.map((a) => accounts[a] ?? null), read: { accounts: [], endpoints: ["a", "b"], match: true } };
    },
  } as unknown as Rpc;
}

function sdkMessage(p: InnerPlan, tables: AddressLookupTableAccount[] = []): Uint8Array {
  const message = new TransactionMessage({ payerKey: VAULT, recentBlockhash: PublicKey.default.toBase58(), instructions: p.instructions.map(web3) });
  return Uint8Array.from(multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: tables, vaultPda: VAULT }));
}

function prepared(payer: PublicKey, purpose: PreparedTxPurpose, instructions: TransactionInstruction[], index = INDEX): PreparedTx {
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message();
  return {
    txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"), purpose, multisig: MULTISIG.toBase58(),
    transactionIndex: index.toString(), feePayer: payer.toBase58(),
    requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map((k) => k.toBase58()),
    squadsInstructions: instructions.filter((i) => i.programId.toBase58() === SQUADS_PROGRAM_ID).map((i) => squadsInstructionName(i.data) ?? "unknown"),
    preludePrograms: [], computeUnitLimit: 0, lastValidBlockHeight: 1000,
  };
}

/** Squads builders standing in for the write builders: inline with or without tables, or through a buffer. */
function builders(mode: { tables?: boolean; buffer?: boolean; index?: bigint; carry?: InnerPlan } = {}) {
  return {
    async createProposal(a: { creator: string; plan: InnerPlan }): Promise<PreparedTx[]> {
      const agent = new PublicKey(a.creator);
      const index = mode.index ?? INDEX;
      const carried = mode.carry ?? a.plan;
      const message = new TransactionMessage({ payerKey: VAULT, recentBlockhash: PublicKey.default.toBase58(), instructions: carried.instructions.map(web3) });
      const alts = mode.tables || mode.buffer ? [tableAccount()] : [];
      const proposal = multisig.instructions.proposalCreate({ multisigPda: MULTISIG, transactionIndex: index, creator: agent, rentPayer: agent });
      if (!mode.buffer) {
        return [prepared(agent, "proposal.create", [multisig.instructions.vaultTransactionCreate({
          multisigPda: MULTISIG, transactionIndex: index, creator: agent, rentPayer: agent, vaultIndex: 0, ephemeralSigners: 0,
          transactionMessage: message, addressLookupTableAccounts: alts, memo: a.plan.memo,
        }), proposal], index)];
      }
      const bytes = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: alts, vaultPda: VAULT });
      const buffer = new PublicKey(transactionBufferPda(MULTISIG.toBase58(), a.creator, 0));
      const digest = createHash("sha256").update(bytes).digest();
      const write = multisig.generated.createTransactionBufferCreateInstruction(
        { multisig: MULTISIG, creator: agent, rentPayer: agent, transactionBuffer: buffer },
        { args: { bufferIndex: 0, vaultIndex: 0, finalBufferHash: [...digest], finalBufferSize: bytes.length, buffer: bytes } },
      );
      const [transaction] = multisig.getTransactionPda({ multisigPda: MULTISIG, index });
      const create = multisig.generated.createVaultTransactionCreateFromBufferInstruction({
        vaultTransactionCreateItemMultisig: MULTISIG, vaultTransactionCreateItemTransaction: transaction,
        vaultTransactionCreateItemCreator: agent, vaultTransactionCreateItemRentPayer: agent,
        vaultTransactionCreateItemSystemProgram: SystemProgram.programId, transactionBuffer: buffer, creator: agent,
      }, { args: { vaultIndex: 0, ephemeralSigners: 0, transactionMessage: new Uint8Array(6), memo: a.plan.memo ?? null } });
      return [
        { ...prepared(agent, "buffer.step", [write], index), sequence: { step: 1, of: 2 } },
        { ...prepared(agent, "proposal.create", [create, proposal], index), sequence: { step: 2, of: 2 } },
      ];
    },
  };
}

function option(p: InnerPlan): AgentRunOption {
  return { id: "swap.singleasset.sol", summary: "Sell SOL for USDC", plan: p, effect: {} };
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the agent's vault message equals the Squads SDK encoding, with and without lookup tables", () => {
  const p = plan(1_000_000, [TABLE.toBase58()]);
  const contents = { [TABLE.toBase58()]: tableAccount().state.addresses.map((a) => a.toBase58()) };
  assert.deepEqual(vaultMessageBytes(p, VAULT.toBase58()), sdkMessage(p));
  assert.deepEqual(vaultMessageBytes(p, VAULT.toBase58(), contents, true), sdkMessage(p, [tableAccount()]));
  assert.ok(vaultMessageBytes(p, VAULT.toBase58(), contents, true).length < vaultMessageBytes(p, VAULT.toBase58()).length);
});

const table = [
  { name: "inline, no tables", mode: {}, tables: false },
  { name: "inline, the builders compacted the message with the plan's table", mode: { tables: true }, tables: true },
];

for (const c of table) {
  test(`draft ${c.name}: one step with the agent's intent, signed through signProposalOnly`, async () => {
    const agent = signer();
    const p = plan(1_000_000, c.tables ? [TABLE.toBase58()] : []);
    const accounts: Record<string, AccountInfo> = c.tables
      ? { [TABLE.toBase58()]: { address: TABLE.toBase58(), owner: "AddressLookupTab1e1111111111111111111111111", lamports: "1", executable: false, dataB64: tableBytes(tableAccount()), slot: 1 } }
      : {};
    const draft = await draftProposal({ rpc: rpc(accounts), agent: agent.address, multisig: MULTISIG.toBase58(), runId: "run-7", option: option(p), transactionIndex: "8", builders: builders(c.mode) });
    assert.equal(draft.plan.memo, "agent:run-7");
    assert.equal(draft.steps.length, 1);
    const step = draft.steps[0]!;
    assert.deepEqual(step.intent, {
      action: "vault.create", multisig: MULTISIG.toBase58(), vaultIndex: 0, transactionIndex: "8",
      payloadHash: sha(sdkMessage(p, c.tables ? [tableAccount()] : [])),
    });
    const signed = await signDraftStep(step, agent);
    const bytes = Buffer.from(signed.txB64, "base64");
    assert.ok(verifyAgentSignature(agent.address, bytes.subarray(65), bytes.subarray(1, 65)));
  });
}

test("draft refuses a prepared proposal that carries another plan than the one the agent chose", async () => {
  const agent = signer();
  const chosen = plan(1_000_000);
  await assert.rejects(
    draftProposal({ rpc: rpc(), agent: agent.address, multisig: MULTISIG.toBase58(), runId: "run-7", option: option(chosen), transactionIndex: "8", builders: builders({ carry: plan(9_000_000) }) }),
    (e: unknown) => isTxRefusedError(e) && e.refusal.code === "declarationMismatch" && /hashes to/.test(e.refusal.detail ?? ""),
  );
});

test("draft refuses a proposal at another index than the options were sized for", async () => {
  const agent = signer();
  await assert.rejects(
    draftProposal({ rpc: rpc(), agent: agent.address, multisig: MULTISIG.toBase58(), runId: "run-7", option: option(plan()), transactionIndex: "8", builders: builders({ index: 9n }) }),
    (e: unknown) => isTxRefusedError(e) && ["wrongTransactionIndex", "wrongPda"].includes(e.refusal.code),
  );
});

test("draft through a buffer: the write is a buffer.write of the complete message, the create waits for the buffer read", async () => {
  const agent = signer();
  const p = plan(1_000_000, [TABLE.toBase58()]);
  const accounts: Record<string, AccountInfo> = {
    [TABLE.toBase58()]: { address: TABLE.toBase58(), owner: "AddressLookupTab1e1111111111111111111111111", lamports: "1", executable: false, dataB64: tableBytes(tableAccount()), slot: 1 },
  };
  const draft = await draftProposal({ rpc: rpc(accounts), agent: agent.address, multisig: MULTISIG.toBase58(), runId: "run-7", option: option(p), transactionIndex: "8", builders: builders({ buffer: true }) });
  assert.equal(draft.steps.length, 2);
  const [write, create] = draft.steps as [typeof draft.steps[0], typeof draft.steps[0]];
  assert.equal(write.intent.action, "buffer.write");
  assert.equal(write.intent.payloadHash, sha(sdkMessage(p, [tableAccount()])));
  assert.deepEqual(write.options.vaultMessage, sdkMessage(p, [tableAccount()]));
  await signDraftStep(write, agent);
  assert.equal(create.intent.action, "vault.create");
  assert.equal(create.buffer, transactionBufferPda(MULTISIG.toBase58(), agent.address, 0));
  await assert.rejects(signDraftStep(create, agent), /Read the transaction buffer/);
});

// Signing-path review QA-03a, HIGH-2: lookup tables are accepted only as the signing path accepts them.
test("lookup tables must be active tables owned by the lookup table program, from two distinct endpoints", async () => {
  const ALT = "AddressLookupTab1e1111111111111111111111111", address = TABLE.toBase58();
  const good = { address, owner: ALT, lamports: "1", executable: false, dataB64: tableBytes(tableAccount()), slot: 1 };
  const deactivated = Buffer.from(good.dataB64, "base64");
  deactivated.writeBigUInt64LE(9n, 4);
  assert.deepEqual((await readLookupTables(rpc({ [address]: good }), [address]))[address],
    tableAccount().state.addresses.map((k) => k.toBase58()));
  await assert.rejects(readLookupTables(rpc({ [address]: { ...good, owner: Keypair.generate().publicKey.toBase58() } }), [address]), /owner/);
  await assert.rejects(readLookupTables(rpc({ [address]: { ...good, dataB64: deactivated.toString("base64") } }), [address]), /deactivated/);
  const oneEndpoint = { ...rpc({ [address]: good }), async readVerified(addresses: string[]) {
    return { accounts: addresses.map(() => good), read: { accounts: [], endpoints: ["a", "a"], match: true } };
  } } as unknown as Rpc;
  await assert.rejects(readLookupTables(oneEndpoint, [address]), /disagree/);
});
