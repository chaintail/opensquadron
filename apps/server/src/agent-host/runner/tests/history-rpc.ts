/** Synthetic Squads SDK vectors and local tagged receipts. No wallet, credentials or network. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AccountInfo, Address, ReadOptions, RpcClient } from "@opensquadron/contracts";
import { accountFilters, proposalPda, transactionPda } from "@opensquadron/squads";

type Vector = { name: string; input: { address: string; owner: string; dataHex: string } };
const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as { cases: Vector[] };
const bytes = (name: string) => Buffer.from(vectors.cases.find(row => row.name === name)!.input.dataHex, "hex");
const base = vectors.cases.find(row => row.name === "multisig_rent_some")!.input;
const limit = accountFilters("SpendingLimit")[0]!;
type Status = "approved" | "executed" | "active" | "rejected" | "cancelled";

export function retainedRows(count: number, approvals = 1): [bigint, Status][] {
  return Array.from({ length: count }, (_, i) => [BigInt(i + 1), i < approvals ? "approved" : "executed"]);
}

export function historyRpc(ceiling: bigint, rows: Iterable<readonly [bigint, Status]>) {
  const bank = new Map<Address, AccountInfo>();
  const multisig = base.address;
  const add = (address: string, data: Buffer) => bank.set(address, {
    address, owner: base.owner, lamports: "1", executable: false, dataB64: data.toString("base64"), slot: 100,
  });
  const state = bytes("multisig_rent_some");
  // SDK layout after discriminator, create key, config authority, threshold and time lock.
  state.writeBigUInt64LE(ceiling, 78);
  state.writeBigUInt64LE(ceiling < 2n ? ceiling : 2n, 86);
  add(multisig, state);
  for (const [index, status] of rows) {
    const header = bytes("proposal_" + status);
    header.writeBigUInt64LE(index, 40);
    add(proposalPda(multisig, String(index)), header);
    const payload = bytes("vault_transaction_transfer_no_lookup");
    payload.writeBigUInt64LE(index, 72);
    add(transactionPda(multisig, String(index)), payload);
  }
  const reads: { keys: string[]; options?: ReadOptions }[] = [];
  const calls = { listings: 0, forbidden: 0 };
  const lookup = (address: string) => bank.get(address) ?? null;
  const forbidden = async (): Promise<never> => { calls.forbidden++; throw new Error("Unexpected RPC"); };
  const rpc: RpcClient = {
    endpoint: "https://a.test",
    getAccount: async key => lookup(key),
    getAccounts: async keys => keys.map(lookup),
    getProgramAccounts: async (_program, filters) => {
      const first = filters[0];
      if (first && "memcmp" in first && "memcmp" in limit && first.memcmp.bytesB58 === limit.memcmp.bytesB58) return [];
      calls.listings++;
      throw new Error("Program listing disabled");
    },
    async readVerified(keys, options) {
      reads.push({ keys, options });
      const accounts = keys.map(lookup);
      return { accounts, read: { match: true, endpoints: ["https://a.test", "https://b.test"],
        accounts: accounts.map((row, i) => ({ address: keys[i]!, slot: row?.slot ?? 100,
          dataHash: createHash("sha256").update(Buffer.from([row ? 1 : 0])).update(Buffer.from(row?.dataB64 ?? "", "base64")).digest("hex") })),
      } };
    },
    getLatestBlockhash: forbidden, simulate: forbidden, send: forbidden, getSignatureStatuses: forbidden,
    getSolBalance: forbidden, getTokenBalances: forbidden, getLookupTable: forbidden, simulateWithDiffs: forbidden,
    getPriorityFee: forbidden, confirm: forbidden, sendAndConfirm: forbidden, readClock: forbidden,
  };
  return { rpc, bank, reads, calls, multisig };
}
