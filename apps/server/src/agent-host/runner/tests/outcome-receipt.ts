import { strict as assert } from "node:assert";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { proposalPda, SQUADS_PROGRAM_ID, transactionPda } from "@opensquadron/txcheck";
import type { ExecuteSignatureLookupHint } from "@opensquadron/agent";
import { encodeBase58, decodeBase58 } from "../../../core/base58.ts";
import { createVerifiedExecuteSignatureLookup } from "../execute-signature.ts";

// Deterministic, offline-only receipt data. No RPC transport or wallet is used.
const hash = (tag: string) => createHash("sha256").update(tag).digest();
const signers = ["owner", "member"].map(label => createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), hash("offline AGT-02 " + label)]),
  format: "der", type: "pkcs8",
}));
const key = (i: number) => encodeBase58(Buffer.from(createPublicKey(signers[i]!).export({ format: "jwk" }).x!, "base64url"));
export const payer = key(0);
export const member = key(1);
export const squad = encodeBase58(hash("offline AGT-02 squad"));
const proposal = proposalPda(squad, 7n);
const system = "11111111111111111111111111111111";
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const execute = "vault_transaction_execute";
export const reject = "proposal_reject";
export const cancel = "proposal_cancel_v2";

export function packet(name = execute, options: {
  index?: bigint; signer?: number; readOnlyProposal?: boolean; readOnlyMember?: boolean;
  memoBytes?: number; priorityFee?: bigint; wrongSystem?: boolean; args?: number[]; zeroLimit?: boolean; extraVote?: boolean;
} = {}): Buffer {
  const index = options.index ?? 7n;
  const keys = [payer, member, proposalPda(squad, index), squad, transactionPda(squad, index), SQUADS_PROGRAM_ID, system, memo];
  const signer = options.signer ?? 1;
  const accounts = name === execute ? [3, 2, 4, signer] : [3, signer, 2, ...(name === cancel ? [options.wrongSystem ? 7 : 6] : [])];
  const disc = (instruction: string) => hash("global:" + instruction).subarray(0, 8);
  const args = options.args ?? (name === execute ? [] : [0]);
  const ix = [{ program: 5, accounts, data: Buffer.concat([disc(name), Buffer.from(args)]) }];
  if (options.memoBytes) ix.push({ program: 7, accounts: [], data: Buffer.alloc(options.memoBytes, 65) });
  if (options.extraVote) ix.push({ program: 5, accounts: [3, 0, 2], data: Buffer.concat([disc(reject), Buffer.of(0)]) });
  const fee = options.priorityFee;
  const config = Buffer.alloc(fee === undefined ? 8 : 16);
  if (fee !== undefined) config.writeBigUInt64LE(fee);
  config.writeUInt32LE(options.zeroLimit ? 0 : 300_000, config.length - 8);
  config.writeUInt32LE(64_000_000, config.length - 4);
  const msg = Buffer.concat([
    Buffer.from([0x81, 2, options.readOnlyMember ? 1 : 0, options.readOnlyProposal ? 6 : 5, fee === undefined ? 12 : 15, 0, 0, 0]),
    hash("offline AGT-02 recent blockhash"), Buffer.of(ix.length, keys.length), ...keys.map(decodeBase58), config,
    ...ix.map(i => Buffer.of(i.program, i.accounts.length, i.data.length & 255, i.data.length >>> 8)),
    ...ix.flatMap(i => [Buffer.from(i.accounts), i.data]),
  ]);
  return Buffer.concat([msg, ...signers.map(k => sign(null, msg, k))]);
}

export async function inspect(bytes: Buffer, options: {
  hint?: ExecuteSignatureLookupHint;
  primary?: object;
  secondary?: object;
  signature?: string;
  listedSlot?: number;
  id?: number;
} = {}) {
  const sig = options.signature ?? encodeBase58(bytes.subarray(-128, -64));
  const tx = { slot: 900, version: 1, meta: { err: null, status: { Ok: null }, loadedAddresses: { writable: [], readonly: [] } },
    transaction: [bytes.toString("base64"), "base64"] };
  const requests: { method: string; secondary: boolean; params: unknown[] }[] = [];
  let lookups = 0;
  const lookup = createVerifiedExecuteSignatureLookup({
    primaryRpcUrl: "https://a.example.com", secondaryRpcUrl: "https://b.example.net",
    rpc: { async readVerified() { lookups++; throw new Error("No v1 lookups"); } },
    fetcher: async (url, init) => {
      const { method, params } = JSON.parse(String(init?.body));
      const secondary = String(url).startsWith("https://b.");
      requests.push({ method, secondary, params });
      const success = [{ signature: sig, slot: options.listedSlot ?? 900, confirmationStatus: "finalized", err: null }];
      const result = method === "getSignaturesForAddress" ? (params[0] === proposal ? success : [])
        : { ...tx, ...(secondary ? options.secondary : options.primary) };
      return Response.json({ jsonrpc: "2.0", id: options.id ?? 1, result });
    },
  });
  const result = await lookup.inspect(squad, "7", {
    minSlot: 900, executeSigners: [member], voteSigners: [member], ...options.hint,
  });
  assert.equal(lookups, 0);
  assert.equal(result.callsUsed, requests.length);
  const reads = requests.filter(r => r.method === "getTransaction");
  for (const r of reads) {
    assert.deepEqual(r.params, [sig, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  }
  return { result, sig, reads, requests };
}
