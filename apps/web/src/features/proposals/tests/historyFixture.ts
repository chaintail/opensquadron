/** Offline-only. An inbox with a full first page, a sparse index range and
 * older records. Detail reads are separate and can observe a concurrent vote. */
import type { DataHookName, DataHookParams, DataHookResult, ProposalView } from "@opensquadron/contracts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { KEYS, OBSERVED_AT } from "./support.ts";

export interface HistorySteering {
  checked?: boolean;
  completeError?: boolean;
  detailError?: boolean;
  error?: boolean;
  failNext?: boolean;
  holdNext?: boolean;
  closed?: boolean;
  wrongIndex?: boolean;
  emptyStart?: boolean;
  extraIndex?: string;
  completed?: number;
  cancelled?: number;
  requests?: (string | null)[];
  details?: string[];
}

export function historyData() {
  const data = createFixtureData();
  const original = (i: string) => data.proposals.find(row => row.index === i)!;
  const multisig = data.snapshot.multisig;
  const simple = (index: number, status: ProposalView["status"]): ProposalView => ({
    ...structuredClone(original("2")), multisig, index: String(index), flags: [], status,
    statusAt: OBSERVED_AT - (151 - index) * 60_000, stale: index <= 5, cancelled: [], rejected: [],
    approved: status === "draft" ? [] : status === "active" ? [KEYS.treasurer] : [KEYS.treasurer, KEYS.controller],
  });
  const approved = (index: number, kind: ProposalView["kind"]): ProposalView => {
    const p = simple(index, "approved");
    p.kind = kind;
    if (kind === "config") {
      p.actions = structuredClone(original("1").actions);
      delete p.vaultIndex;
    } else {
      p.executableAt = p.statusAt + data.snapshot.timeLockSec * 1000;
      p.executeCheck = { scope: "execute", verdict: "confirmed", diffs: [] };
    }
    return p;
  };
  data.snapshot.transactionIndex = "150";
  data.snapshot.staleTransactionIndex = "5";
  data.proposals = [
    ...Array.from({ length: 50 }, (_, i) => simple(150 - i, "executed")),
    { ...simple(6, "active"), memo: "Older vote" }, approved(5, "vault"), approved(4, "batch"),
    approved(3, "config"), simple(2, "draft"), { ...simple(1, "executed"), memo: "Earlier payment" },
  ];
  data.proposals[0]!.memo = "Invoice 123 and proposal #6";
  return data;
}

export function historyProvider(state: HistorySteering): DataProvider {
  const data = historyData();
  if (state.extraIndex) {
    data.snapshot.transactionIndex = state.extraIndex;
    // This record is directly readable even when discovery has no usable first page.
    data.proposals.push({ ...data.proposals[0]!, index: state.extraIndex });
  }
  const inner = createFixtureProvider(data);
  const small = createFixtureData();
  small.snapshot.multisig = KEYS.director;
  small.proposals = [{ ...data.proposals[0]!, multisig: KEYS.director, index: "23" }];
  const alternate = createFixtureProvider(small);
  function current(p: ProposalView): ProposalView {
    return state.closed && p.index === "6"
      ? { ...p, status: "executed", statusAt: OBSERVED_AT, approved: [KEYS.controller, KEYS.treasurer] }
      : p;
  }
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, ctx: DataReadContext): Promise<DataHookResult<N>> {
      if ("multisig" in params && params.multisig === KEYS.director) return alternate.read(name, params, ctx);
      const result = await inner.read(name, params, ctx);
      ctx.signal.throwIfAborted();
      if (name === "useProposal") {
        const detail = result as ProposalView;
        (state.details ??= []).push(detail.index);
        if (state.detailError) throw new Error("Direct read unavailable");
        return (state.wrongIndex ? data.proposals[0]! : current(detail)) as DataHookResult<N>;
      }
      if (name !== "useProposals") return result;
      const rows = (result as ProposalView[]).map(current);
      if (!ctx.history) {
        state.completed = (state.completed ?? 0) + 1;
        if (state.completeError) throw new Error("Full history unavailable");
        return rows as DataHookResult<N>;
      }
      const cursor = ctx.history.beforeIndex;
      (state.requests ??= []).push(cursor);
      if (cursor === null) {
        if (state.error) throw new Error("First page unavailable");
        ctx.history.report("101", !!state.checked);
        return (state.emptyStart ? [] : rows.filter(p => BigInt(p.index) >= 101n ||
          (state.checked && (p.index === "5" || p.index === "4" || (p.index === "6" && !state.closed))))) as DataHookResult<N>;
      }
      if (state.holdNext) await new Promise<void>((resolve, reject) => {
        const abort = () => {
          state.cancelled = (state.cancelled ?? 0) + 1;
          window.removeEventListener("release-history", release);
          reject(ctx.signal.reason);
        };
        const release = () => { ctx.signal.removeEventListener("abort", abort); resolve(); };
        window.addEventListener("release-history", release, { once: true });
        ctx.signal.addEventListener("abort", abort, { once: true });
      });
      ctx.signal.throwIfAborted();
      if (state.failNext) throw new Error("Page unavailable");
      if (cursor === "101") {
        ctx.history.report("51", false);
        return [] as ProposalView[] as DataHookResult<N>;
      }
      if (cursor !== "51") throw new Error("Wrong continuation");
      ctx.history.report(null, false);
      return rows.filter(row => BigInt(row.index) < 51n) as DataHookResult<N>;
    },
  };
}
