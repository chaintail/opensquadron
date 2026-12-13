/** Synthetic RPC evidence. No real signature, account, token, network or wallet is used. */
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage } from "@solana/web3.js";
import * as sdk from "@sqds/multisig";
import type { ProposalView, RpcTransaction } from "@opensquadron/contracts";
import { verifiedDataHash } from "@opensquadron/contracts";
import { AgentRunRecordSchema, agentMemo, canonicalJson } from "@opensquadron/contracts/agentic";
import type { AgentView } from "@opensquadron/contracts/agentic";
import runJson from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { CLOCK_SYSVAR } from "@opensquadron/solana";
import { SQUADS_PROGRAM_ID, squadronSnapshot, transactionBufferPda } from "@opensquadron/squads";
import { sha256Hex } from "@opensquadron/txcheck";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { defaultSettings } from "../../../app/settings.ts";
import { base58, WALLET_KEY } from "../../../features/connect/e2e/harness/wallet.ts";

const key = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + n));
const createKey = key(14);
const [multisig, bump] = sdk.getMultisigPda({ createKey });
export const MULTISIG = multisig.toBase58();
const creator = new PublicKey(runJson.multisig);
const [vault, vaultBump] = sdk.getVaultPda({ multisigPda: multisig, index: 1 });
const [transaction, transactionBump] = sdk.getTransactionPda({ multisigPda: multisig, index: 6n });
const [proposal, proposalBump] = sdk.getProposalPda({ multisigPda: multisig, transactionIndex: 6n });
export const endpoints: [string, string] = ["https://test-vault-a.invalid", "https://test-vault-b.invalid"];
const slot = 10_800;
export type WireRequest = { method: string; params: unknown[]; id: string | number };

export async function chain(wallet = WALLET_KEY, mode: "direct" | "alt" | "buffer" | "both" = "direct") {
  const buffered = mode === "buffer" || mode === "both";
  const useTable = mode === "alt" || mode === "both";
  const run = structuredClone(AgentRunRecordSchema.parse(runJson));
  run.multisig = MULTISIG;
  run.inputsHash = sha256Hex(new TextEncoder().encode(canonicalJson(run.inputs)));
  const agent: AgentView = {
    multisig: MULTISIG, key: creator.toBase58(), label: "Sam", state: "active", duties: ["audit"], mode: "rule",
    provider: "none", proposalsCreated: 1, rentLamports: "0", createdAt: run.at - 45_000,
  };
  const options = { members: true, mask: 1, creator, owner: SQUADS_PROGRAM_ID, now: Date.now(), genesis: GENESIS_HASH["mainnet-beta"] };
  function squad() {
    return sdk.accounts.Multisig.fromArgs({
      createKey, bump, configAuthority: PublicKey.default, threshold: 1, timeLock: 0, transactionIndex: 6,
      staleTransactionIndex: 0, rentCollector: null,
      members: [
        { key: key(51), permissions: { mask: 7 } },
        ...(options.members ? [{ key: new PublicKey(wallet), permissions: { mask: 7 } }] : []),
        { key: creator, permissions: { mask: options.mask } },
      ],
    }).serialize()[0];
  }
  const state = sdk.accounts.Proposal.fromArgs({
    multisig, transactionIndex: 6, bump: proposalBump, approved: [], rejected: [], cancelled: [],
    status: { __kind: "Active", timestamp: Math.floor(run.at / 1000) },
  });
  const recipient = key(80);
  const tableData = Buffer.alloc(88);
  tableData.writeUInt32LE(1);
  tableData.writeBigUInt64LE(0xffffffffffffffffn, 4);
  tableData.set(recipient.toBytes(), 56);
  const table = new AddressLookupTableAccount({ key: key(95), state: AddressLookupTableAccount.deserialize(tableData) });
  const tables = useTable ? [table] : [];
  const ix = SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports: 19 });
  const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions: [ix] });
  const compact = Buffer.from(sdk.utils.transactionMessageToMultisigTransactionMessageBytes({
    message, vaultPda: vault, addressLookupTableAccounts: tables,
  }));
  const msg = sdk.types.transactionMessageBeet.deserialize(compact)[0];
  const stored = () => sdk.accounts.VaultTransaction.fromArgs({
    multisig, creator: options.creator, index: 6, bump: transactionBump, vaultIndex: 1, vaultBump, ephemeralSignerBumps: new Uint8Array(),
    message: {
      ...msg,
      instructions: msg.instructions.map(item => ({ ...item, accountIndexes: Uint8Array.from(item.accountIndexes), data: Uint8Array.from(item.data) })),
      addressTableLookups: msg.addressTableLookups.map(item => ({
        ...item, writableIndexes: Uint8Array.from(item.writableIndexes), readonlyIndexes: Uint8Array.from(item.readonlyIndexes),
      })),
    },
  });
  const memo = agentMemo(run.runId);
  const chosen = run.options.find(o => o.id === run.chosen?.id)!;
  chosen.plan = {
    vaultIndex: 1, ephemeralSigners: 0, actions: [], lookupTables: tables.map(t => t.key.toBase58()), memo,
    instructions: [{ programId: ix.programId.toBase58(), dataB64: ix.data.toString("base64"),
      keys: ix.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })) }],
  };
  const buffer = new PublicKey(transactionBufferPda(MULTISIG, creator.toBase58(), 1));
  const create = buffered ? sdk.generated.createVaultTransactionCreateFromBufferInstruction({
    vaultTransactionCreateItemMultisig: multisig, vaultTransactionCreateItemTransaction: transaction,
    vaultTransactionCreateItemCreator: creator, vaultTransactionCreateItemRentPayer: creator,
    vaultTransactionCreateItemSystemProgram: SystemProgram.programId, transactionBuffer: buffer, creator,
  }, { args: { vaultIndex: 1, ephemeralSigners: 0, transactionMessage: new Uint8Array(6), memo } })
    : sdk.instructions.vaultTransactionCreate({
      multisigPda: multisig, transactionIndex: 6n, creator, rentPayer: creator, vaultIndex: 1, ephemeralSigners: 0,
      transactionMessage: message, addressLookupTableAccounts: tables, memo,
    });
  const outer = new TransactionMessage({
    payerKey: creator, recentBlockhash: PublicKey.default.toBase58(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 }), create,
      sdk.instructions.proposalCreate({ multisigPda: multisig, transactionIndex: 6n, creator, rentPayer: creator }),
    ],
  }).compileToV0Message();
  const signature = run.proposal!.sig;
  const tx: RpcTransaction = {
    slot: slot - 100, meta: { err: null },
    transaction: { signatures: [signature], message: {
      accountKeys: outer.staticAccountKeys.map(k => k.toBase58()),
      instructions: outer.compiledInstructions.map(i => ({
        programIdIndex: i.programIdIndex, accounts: [...i.accountKeyIndexes], data: base58([...i.data]),
      })),
    } },
  };
  const counter = { history: 0, transactions: 0, requests: 0 };
  function account(address: string) {
    const clock = Buffer.alloc(40);
    clock.writeBigUInt64LE(BigInt(slot));
    clock.writeBigInt64LE(BigInt(Math.floor(options.now / 1000)), 32);
    const body = address === MULTISIG ? squad() : address === CLOCK_SYSVAR ? clock :
      address === proposal.toBase58() ? state.serialize()[0] : address === transaction.toBase58() ? stored().serialize()[0] :
        address === table.key.toBase58() ? tableData : null;
    if (!body) return null;
    const owner = address === CLOCK_SYSVAR ? "Sysvar1111111111111111111111111111111111111" :
      address === table.key.toBase58() ? "AddressLookupTab1e1111111111111111111111111" : options.owner;
    return { owner, executable: false, lamports: 10, data: [body.toString("base64"), "base64"] };
  }
  function reply({ method, params, id }: WireRequest) {
    counter.requests++;
    let result: unknown;
    if (method === "getGenesisHash") result = options.genesis;
    else if (method === "getMultipleAccounts") result = { context: { slot }, value: (params[0] as string[]).map(account) };
    else if (method === "getTransaction") {
      counter.transactions++;
      result = params[0] === signature ? tx : null;
    } else if (method === "getSignaturesForAddress") {
      counter.history++;
      result = params[0] === transaction.toBase58() ? [{ signature, err: null, slot: tx.slot }] : [];
    } else throw new Error("Unexpected RPC method");
    return { id, jsonrpc: "2.0", result };
  }
  const request: typeof fetch = async (_url, init) => {
    if (init?.credentials !== "omit" || init?.cache !== "no-store" || new Headers(init?.headers).has("authorization")) throw new Error();
    const body = JSON.parse(String(init.body));
    return Response.json(Array.isArray(body) ? body.map(reply) : reply(body));
  };
  const view: ProposalView = {
    multisig: MULTISIG, creator: creator.toBase58(), index: "6", kind: "vault", vaultIndex: 1, status: "active",
    stale: false, statusAt: run.at, threshold: 1, rejectCutoff: 2, approved: [], rejected: [], cancelled: [], actions: [], flags: [],
    pdas: { transaction: transaction.toBase58(), proposal: proposal.toBase58() }, innerMessageB64: compact.toString("base64"),
    read: { match: true, endpoints, accounts: await Promise.all([multisig, proposal, transaction].map(async a => ({
      address: a.toBase58(), slot, dataHash: await verifiedDataHash(Buffer.from(account(a.toBase58())!.data[0]!, "base64")),
    }))) },
  };
  const snapshot = squadronSnapshot({ address: MULTISIG, dataB64: squad().toString("base64"), owner: SQUADS_PROGRAM_ID, lamports: "10", executable: false, slot }, [], [1]);
  const settings = { ...defaultSettings({ serverUrl: "https://service.invalid" }), rpcPrimary: endpoints[0], rpcSecondary: endpoints[1] };
  const scope = { request, settings, agent, wallet, multisig: MULTISIG };
  return { scope, agent, run, chosen, tx, counter, options, view, snapshot, reply, tableData };
}
