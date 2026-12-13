/** Read-only RPC responses from SDK account vectors. No LiteSVM initialization, identity or signing. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as sdk from "@sqds/multisig";
import type { AccountInfo } from "@opensquadron/contracts";
import { DOVES_PROGRAM_ID, JUPITER_POOL, JUPITER_POOL_CUSTODY_PINS, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import { decodeBase58, encodeBase58 } from "../../../apps/server/src/core/base58.ts";

type Vector = { name: string; input: { address: string; owner: string; dataHex: string } };
const { cases } = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as { cases: Vector[] };
const vector = (name: string) => cases.find(c => c.name === name)!.input;
const squad = vector("multisig_rent_none");
const multisigPda = new PublicKey(squad.address);
const [vault] = sdk.getVaultPda({ multisigPda, index: 0 });
const [original] = sdk.accounts.Multisig.deserialize(Buffer.from(squad.dataHex, "hex"));
const [proposal] = sdk.accounts.Proposal.deserialize(Buffer.from(vector("proposal_approved").dataHex, "hex"));
const [payload] = sdk.accounts.VaultTransaction.deserialize(Buffer.from(vector("vault_transaction_transfer_no_lookup").dataHex, "hex"));
const proposalTag = encodeBase58(Uint8Array.from(sdk.accounts.proposalDiscriminator));
export const multisig = squad.address;
export const native = "So11111111111111111111111111111111111111112";
export const time = Date.UTC(2026, 11, 12, 12);
export type Call = { id: string | number; method: string; params?: unknown[] };
type Filter = { dataSize: number } | { memcmp: { offset: number; bytes: string } };
type Config = { withContext?: boolean; filters?: Filter[] };
export const listing = (c: Call) => c.method === "getProgramAccounts" &&
  (c.params?.[1] as Config)?.filters?.some(f => "memcmp" in f && f.memcmp.bytes === proposalTag);
export const addresses = (c: Call): string[] => c.method === "getMultipleAccounts" ? c.params![0] as string[] :
  c.method === "getAccountInfo" ? [String(c.params![0])] : [];

export type LedgerSize = 8 | 1001 | 3201 | 3701;

export function capacityLedger(size: LedgerSize) {
  assert.ok(proposal.multisig.equals(multisigPda) && payload.multisig.equals(multisigPda));
  const rows = new Map<string, { owner: string; data: Buffer; lamports: number }>();
  const proposals = new Map<string, number>();
  const transactions = new Map<string, number>();
  function group(threshold: number) {
    rows.set(multisig, { owner: squad.owner, lamports: 1, data: sdk.accounts.Multisig.fromArgs({
      ...original, threshold, transactionIndex: size, staleTransactionIndex: 0,
    }).serialize()[0] });
  }
  group(original.threshold);
  function put(i: number, active: boolean) {
    const index = BigInt(i);
    const [p, bump] = sdk.getProposalPda({ multisigPda, transactionIndex: index });
    const [tx, txBump] = sdk.getTransactionPda({ multisigPda, index });
    const timestamp = i === size && !active ? time / 1000 + 60 : time / 1000 - (size - i + 1) * 120;
    proposals.set(p.toBase58(), i);
    transactions.set(tx.toBase58(), i);
    rows.set(p.toBase58(), { owner: squad.owner, lamports: 1, data: sdk.accounts.Proposal.fromArgs({
      ...proposal, transactionIndex: i, bump, approved: active ? [] : proposal.approved,
      status: i === 1 ? { __kind: "Approved", timestamp } :
        active ? { __kind: "Active", timestamp } : { __kind: "Executed", timestamp },
    }).serialize()[0] });
    rows.set(tx.toBase58(), { owner: squad.owner, lamports: 1, data: sdk.accounts.VaultTransaction.fromArgs({
      ...payload, index: i, bump: txBump,
    }).serialize()[0] });
  }
  for (let i = 1; i <= size; i++) put(i, i === size);
  assert.equal(proposals.size, size);
  assert.equal(transactions.size, size);
  const recording = new URL("../../../packages/venue-jupiter/src/read/fixtures/mainnet.json", import.meta.url);
  const { accounts } = JSON.parse(readFileSync(recording, "utf8")) as { accounts: Record<string, AccountInfo> };
  const market = new Set([JUPITER_POOL, ...JUPITER_POOL_CUSTODY_PINS]);
  for (const a of Object.values(accounts)) {
    if (a.owner === DOVES_PROGRAM_ID || (a.owner === JUPITER_PROGRAM_ID && market.has(a.address))) {
      rows.set(a.address, { owner: a.owner, data: Buffer.from(a.dataB64, "base64"), lamports: Number(a.lamports) });
    }
  }

  // A closed proposal has no header or payload. Keep the canonical PDA maps
  // so the study can prove the absent header was actually read by both legs.
  const closed = new Set<number>();
  function closeProposal(i: number) {
    assert.ok(Number.isSafeInteger(i) && i >= 1 && i <= size && !closed.has(i));
    const index = BigInt(i);
    assert.ok(rows.delete(sdk.getProposalPda({ multisigPda, transactionIndex: index })[0].toBase58()));
    assert.ok(rows.delete(sdk.getTransactionPda({ multisigPda, index })[0].toBase58()));
    closed.add(i);
    slot++;
  }

  let slot = 400_000_000;
  function update(lamports: number) {
    rows.set(vault.toBase58(), { owner: SystemProgram.programId.toBase58(), data: Buffer.alloc(0), lamports });
    slot++;
  }
  update(500_000_000);

  function answer(call: Call, disagreement = false) {
    const { id, method, params = [] } = call;
    const respond = (result: unknown) => ({ id, jsonrpc: "2.0", result });
    const observed = (value: unknown) => respond({ context: { slot }, value });
    const get = (key: string) => {
      const item = rows.get(key);
      if (!item) return null;
      const bytes = Buffer.from(item.data);
      if (disagreement && key === multisig) bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
      return { owner: item.owner, lamports: item.lamports, executable: false, rentEpoch: 0,
        space: bytes.length, data: [bytes.toString("base64"), "base64"] };
    };
    switch (method) {
      case "getMultipleAccounts": return observed(addresses(call).map(get));
      case "getAccountInfo": return observed(get(String(params[0])));
      case "getBalance": return observed(get(String(params[0]))?.lamports ?? 0);
      case "getProgramAccounts": {
        const { filters = [], withContext } = (params[1] ?? {}) as Config;
        const tests = filters.map(f => {
          if ("dataSize" in f) return (data: Buffer) => data.length === f.dataSize;
          const { offset, bytes } = f.memcmp;
          const expected = decodeBase58(bytes);
          return (data: Buffer) => data.subarray(offset, offset + expected.length).equals(expected);
        });
        const matches = [...rows].filter(([, a]) => a.owner === params[0] && tests.every(test => test(a.data)))
          .map(([pubkey]) => ({ pubkey, account: get(pubkey) }));
        if (listing(call)) assert.equal(matches.length, size - closed.size);
        return withContext ? observed(matches) : respond(matches);
      }
      case "getTokenAccountsByOwner": return observed([]);
      case "getGenesisHash": return respond("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
      case "getSignaturesForAddress": return respond([]);
      case "getSlot": case "getBlockHeight": return respond(slot);
      case "getHealth": return respond("ok");
      case "getBlockTime": return respond(time / 1000);
      default: throw new Error("Unexpected rehearsal method");
    }
  }
  // A status transition within the newest window, with no new index or change
  // to the multisig header. A count-only comparison cannot catch this.
  function markLatestExecuted() {
    put(size, false);
    slot++;
  }
  // The full proposal history is byte-for-byte unchanged in this control.
  function changeGroupThreshold() {
    assert.equal(original.threshold, 2);
    group(1);
    slot++;
  }
  return { size, vaultAddress: vault.toBase58(), proposals, transactions, update, closeProposal, markLatestExecuted, changeGroupThreshold, answer };
}
