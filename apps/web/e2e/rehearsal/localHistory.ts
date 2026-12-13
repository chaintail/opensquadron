/**
 * Optional, in-memory transaction index for the two loopback RPC servers. Capture only
 * accepted sends from this run. Reads never derive amounts from requests or UI state.
 * https://solana.com/developers/docs/rpc/json-structures
 */
import assert from "node:assert/strict";
import { PublicKey, type VersionedTransaction } from "@solana/web3.js";
import { TOKEN, type Svm } from "@opensquadron/testkit";
import type { TransactionMetadata } from "litesvm/dist/internal.js";
import { encodeBase58 } from "../support/wallet.ts";

function safe(value: bigint) {
  assert(value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(value);
}
// RPC requires JSON integer literals. Preserve every u64 digit through serialization.
function lamports(value: bigint) {
  assert(value >= 0n && value <= 0xffff_ffff_ffff_ffffn);
  return (JSON as JSON & { rawJSON(text: string): unknown }).rawJSON(value.toString());
}
const data58 = (data: Uint8Array) => data.length ? encodeBase58(data) : "";

function snapshot(svm: Svm, keys: PublicKey[]) {
  const accounts = keys.map(key => svm.getAccount(key));
  const amounts = accounts.map(account => account?.lamports ?? 0n);
  const tokens = accounts.flatMap((account, accountIndex) => {
    if (!account?.owner.equals(TOKEN) || account.data.length !== 165) return [];
    const data = account.data;
    assert(data[108] === 1 || data[108] === 2);
    const mint = new PublicKey(data.subarray(0, 32));
    const record = svm.getAccount(mint);
    assert(record && record.owner.equals(TOKEN) && record.data.length === 82 && record.data[45] === 1);
    const decimals = record.data[44]!;
    const amount = data.readBigUInt64LE(64).toString();
    const digits = amount.padStart(decimals + 1, "0");
    const decimal = decimals ? digits.slice(0, -decimals) + "." + digits.slice(-decimals) : digits;
    return [{
      accountIndex, programId: account.owner.toBase58(), mint: mint.toBase58(),
      owner: new PublicKey(data.subarray(32, 64)).toBase58(),
      uiTokenAmount: { amount, decimals, uiAmount: null, uiAmountString: decimals ? decimal.replace(/\.?0+$/, "") : decimal },
    }];
  });
  return { total: amounts.reduce((a, b) => a + b, 0n), balances: amounts.map(lamports), tokens };
}

function record(svm: Svm, tx: VersionedTransaction, pre: ReturnType<typeof snapshot>, info: TransactionMetadata) {
  const { message } = tx;
  const post = snapshot(svm, message.staticAccountKeys);
  const clock = svm.getClock();
  assert(Buffer.from(info.signature()).equals(tx.signatures[0]!));
  return {
    slot: safe(clock.slot), blockTime: safe(clock.unixTimestamp), version: tx.version,
    transaction: {
      signatures: tx.signatures.map(encodeBase58),
      message: {
        header: { ...message.header }, recentBlockhash: message.recentBlockhash,
        accountKeys: message.staticAccountKeys.map(key => key.toBase58()),
        ...(tx.version === 0 ? { addressTableLookups: [] } : {}),
        instructions: message.compiledInstructions.map(ix => ({
          programIdIndex: ix.programIdIndex, accounts: Array.from(ix.accountKeyIndexes), data: data58(ix.data),
        })),
      },
    },
    meta: {
      err: null, fee: lamports(pre.total - post.total), logMessages: info.logs(),
      computeUnitsConsumed: safe(info.computeUnitsConsumed()),
      loadedAddresses: { writable: [], readonly: [] },
      preBalances: pre.balances, postBalances: post.balances,
      preTokenBalances: pre.tokens, postTokenBalances: post.tokens,
      innerInstructions: info.innerInstructions().flatMap((group, index) => !group.length ? [] : [{
        index, instructions: group.map(inner => {
          const ix = inner.instruction();
          return { programIdIndex: ix.programIdIndex(), accounts: Array.from(ix.accounts()),
            data: data58(ix.data()), stackHeight: inner.stackHeight() };
        }),
      }]),
    },
  };
}

type Fault = "lag" | "failed" | "missing" | "disagree" | "duplicate";
type Method = "getTransaction" | "getSignaturesForAddress";

export class LocalHistory {
  private readonly rows = new Map<string, ReturnType<typeof record>>();
  readonly reads: { secondary: boolean; method: Method; key: string }[] = [];
  /** Negative controls only. Never modify the captured record. */
  fault?: Fault;

  before(svm: Svm, tx: VersionedTransaction) {
    assert(svm.inner.getSigverify());
    assert.equal(tx.message.addressTableLookups.length, 0, "Local transaction recorder only supports static accounts");
    const pre = snapshot(svm, tx.message.staticAccountKeys);
    return (info: TransactionMetadata) => {
      const signature = encodeBase58(tx.signatures[0]!);
      assert(!this.rows.has(signature), "Repeated transaction accepted");
      this.rows.set(signature, record(svm, tx, pre, info));
    };
  }

  signatures() { return [...this.rows.keys()]; }

  tokenAccounts(svm: Svm, params: unknown[]) {
    const { programId, mint } = (params[1] ?? {}) as { programId?: string; mint?: string };
    if (programId !== TOKEN.toBase58() && !mint) return [];
    const owner = new PublicKey(String(params[0]));
    return svm.inner.getProgramAccounts(TOKEN.toBytes()).flatMap(entry => {
      const data = Buffer.from(entry.account().data());
      if (data.length !== 165 || !data.subarray(32, 64).equals(owner.toBuffer()) ||
          (mint && new PublicKey(data.subarray(0, 32)).toBase58() !== mint)) return [];
      return [new PublicKey(entry.address).toBase58()];
    });
  }

  read(method: Method, params: unknown[], secondary: boolean) {
    const key = String(params[0]);
    const cfg = params[1] as { commitment?: string; encoding?: string; limit?: number };
    assert.equal(cfg.commitment, "finalized");
    this.reads.push({ secondary, method, key });
    if (method === "getSignaturesForAddress") {
      const rows = [...this.rows].reverse().flatMap(([signature, row]) =>
        row.transaction.message.accountKeys.includes(key) ? [{
          signature, slot: row.slot, err: row.meta.err, blockTime: row.blockTime, memo: null, confirmationStatus: "finalized",
        }] : []);
      if (this.fault === "duplicate" && rows[0]) rows.unshift(rows[0]);
      return rows.slice(0, cfg.limit ?? 1000);
    }
    assert.equal(cfg.encoding, "json");
    const row = this.rows.get(key);
    if (!row || this.fault === "lag") return null;
    if (this.fault === "failed") return { ...row, meta: { ...row.meta, err: { InstructionError: [row.transaction.message.instructions.length - 1, "InvalidArgument"] } } };
    if (this.fault === "missing") return { ...row, meta: { ...row.meta, preTokenBalances: undefined, postTokenBalances: undefined } };
    if (this.fault === "disagree" && secondary) {
      const postTokenBalances = row.meta.postTokenBalances.map(entry => ({
        ...entry, uiTokenAmount: { ...entry.uiTokenAmount, amount: (BigInt(entry.uiTokenAmount.amount) + 1n).toString() },
      }));
      return { ...row, meta: { ...row.meta, postTokenBalances } };
    }
    return row;
  }
}
