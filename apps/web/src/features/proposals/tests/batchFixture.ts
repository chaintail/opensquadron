/** Isolated, read-only data provider. The recorded proposal is used only as
 * a heading. No wallet transaction is built. Raw examples are compact messages. */
import { PublicKey } from "@solana/web3.js";
import type { DataHookName, DataHookParams, DataHookResult, ProposalView, VerifiedRead } from "@opensquadron/contracts";
import { BATCH_WINDOW } from "../../../data/api/index.ts";
import type { BatchItem, DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import { KEYS, OBSERVED_AT } from "./support.ts";

export interface BatchSteering {
  status?: ProposalView["status"];
  size?: number;
  executed?: number;
  stale?: boolean;
  delay?: number;
  missing?: number;
  disagreement?: boolean;
  listDisagreement?: boolean;
  itemMismatch?: number;
  change?: boolean;
  changedDuringRead?: boolean;
  error?: boolean;
  cancelled?: number;
  requests?: number[];
}

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const u64 = (n: bigint) => Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(8 * i)) & 255n));
function compact(keys: string[], accounts: number[], bytes: number[]) {
  return btoa(String.fromCharCode(1, 1, 1, keys.length,
    ...keys.flatMap(k => [...new PublicKey(k).toBytes()]),
    1, keys.length - 1, accounts.length, ...accounts, bytes.length, 0, ...bytes, 0));
}

function item(ordinal: number, from: string): BatchItem {
  const address = key(70 + ordinal);
  const to = KEYS.director;
  if (ordinal === 2) {
    const programId = KEYS.treasurer;
    return {
      ordinal, address, innerMessageB64: compact([from, to, programId], [0, 1], [192, 255, 238]),
      actions: [{ kind: "unknown", programId, dataHex: "c0ffee", accounts: [from, to].map((pubkey, i) => ({
        pubkey, isSigner: i === 0, isWritable: true,
      })) }],
      flags: [{ code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { programId } }],
    };
  }
  if (ordinal === 3) return {
    ordinal, address,
    innerMessageB64: compact([from, key(201), key(202), FIXTURE_USDC, tokenProgram], [1, 3, 2, 0], [12, ...u64(12345678n), 6]),
    actions: [{ kind: "transfer", amount: "12.345678", from: key(201), to: key(202), asset: { mint: FIXTURE_USDC, symbol: "FORGED", decimals: 6 } }],
    flags: [],
  };
  if (ordinal === 4) return { ordinal, address, innerMessageB64: "AQ==", actions: [], flags: [] };
  return {
    ordinal, address, actions: [{ kind: "transfer", amount: ordinal + ".000000001", asset: { mint: "SOL", decimals: 9 }, from, to }],
    flags: [],
    innerMessageB64: compact([from, to, "11111111111111111111111111111111"], [0, 1], [2, 0, 0, 0, ...u64(BigInt(ordinal) * 1_000_000_000n + 1n)]),
  };
}

async function waitForRelease(state: BatchSteering, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    function abort() {
      window.removeEventListener("release-batch", release);
      state.cancelled = (state.cancelled ?? 0) + 1;
      reject(signal.reason);
    }
    function release() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    window.addEventListener("release-batch", release, { once: true });
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function batchProvider(state: BatchSteering): DataProvider {
  const data = createFixtureData();
  const p = data.proposals.find(proposal => proposal.index === "5")!;
  const account = (address: string, hash = "a") => ({ address, dataHash: hash.repeat(64), slot: 135 });
  const header = (changed = false): VerifiedRead => ({
    endpoints: ["https://one.invalid/private", "https://two.invalid/hidden"], match: !state.disagreement,
    accounts: [account(p.multisig), account(p.pdas.proposal), account(p.pdas.transaction, changed ? "b" : "a")],
  });
  p.kind = "batch";
  p.actions = [];
  p.flags = [];
  p.stale = !!state.stale;
  p.status = state.status ?? "approved";
  p.statusAt = OBSERVED_AT;
  p.vaultIndex = data.snapshot.vaults[0]!.index;
  p.read = header();
  if (p.status === "approved") p.executableAt = p.statusAt + data.snapshot.timeLockSec * 1000;
  else delete p.executableAt;
  delete p.simulation;
  delete p.executeCheck;
  delete p.innerMessageB64;
  const inner = createFixtureProvider(data);
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      const row = await inner.read(name, params, context);
      context.signal.throwIfAborted();
      if (name === "useProposals") {
        return (row as ProposalView[]).map(r => r.index === p.index
          ? { ...r, read: { ...header(!!state.change), match: !state.disagreement && !state.listDisagreement } }
          : r) as DataHookResult<N>;
      }
      if (name !== "useProposal" || !("index" in params) || params.index !== p.index) return row;
      const batch = context.batchReview;
      const read = header(!!state.change || !!batch && !!state.changedDuringRead);
      if (batch) {
        const { first } = batch;
        (state.requests ??= []).push(first);
        if (state.delay === first) await waitForRelease(state, context.signal);
        context.signal.throwIfAborted();
        if (state.missing === first) throw Object.assign(new Error("sensitive-example"), { code: "NOT_FOUND" });
        if (state.error) throw new Error("https://one.invalid/private");
        const size = state.size ?? 12;
        const items = Array.from({ length: Math.min(BATCH_WINDOW, size - first + 1) },
          (_, offset) => item(first + offset, data.snapshot.vaults[0]!.address));
        batch.report({ size, executed: state.executed ?? 7, first, vaultIndex: p.vaultIndex!, items,
          read: { ...read, match: state.itemMismatch !== first,
            accounts: [...read.accounts, ...items.map(row => account(row.address, "d"))] } });
      }
      return { ...p, read } as DataHookResult<N>;
    },
  };
}
