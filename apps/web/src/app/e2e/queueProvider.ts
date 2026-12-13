/** Injected by the browser spec only. Keep the real query keys, timers, shell and inbox. */
import type { DataHookName, DataHookParams, DataHookResult, ProposalView } from "@opensquadron/contracts";
import type { DataProvider, DataReadContext } from "../../data/api/index.ts";
import { createFixtureData, createFixtureProvider } from "../../data/fixture/index.ts";
import { LiveDataError } from "../../data/live/errors.ts";
import { WALLET_KEY } from "../../features/connect/e2e/harness/wallet.ts";

export type Outcome = "denied" | "busy" | "one" | "zero" | "waiting";
export type Role = "voter" | "creator" | "outside";

declare global {
  interface Window {
    __queue: {
      outcome: Outcome;
      role: Role;
      decisions: number;
      full: number;
      history: (string | null)[];
      resolve?: () => void;
    };
  }
}

export function createDevProvider(): DataProvider {
  const data = createFixtureData();
  const base = createFixtureProvider(data);
  const row: ProposalView = {
    ...data.proposals.find(p => p.index === "5")!,
    status: "active", approved: [], rejected: [], stale: false,
  };
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      context.signal.throwIfAborted();
      const q = window.__queue;
      if (name === "useSquadron") {
        const multisig = (params as { multisig: string }).multisig;
        const members = data.snapshot.members.map((m, i) => !i && q.role !== "outside"
          ? { ...m, key: WALLET_KEY, initiate: true, vote: q.role === "voter", execute: false }
          : m);
        return { ...data.snapshot, multisig, members } as DataHookResult<N>;
      }
      if (name === "useProposal") {
        const { index, multisig } = params as DataHookParams<"useProposal">;
        return { ...row, index, multisig } as DataHookResult<N>;
      }
      if (name !== "useProposals") return base.read(name, params, context);
      const { multisig } = params as DataHookParams<"useProposals">;
      if (context.history) {
        // StrictMode abandons the first observer on mount. Count only pages delivered to the inbox.
        await Promise.resolve();
        context.signal.throwIfAborted();
        const cursor = context.history.beforeIndex;
        q.history.push(cursor);
        context.history.report(cursor ? null : "5", false);
        return [{ ...row, multisig, index: cursor ? "4" : "5" }] as DataHookResult<N>;
      }
      if (!context.decisionsOnly) {
        q.full++;
        return base.read(name, params, context);
      }
      q.decisions++;
      if (q.outcome === "waiting") await new Promise<void>(resolve => { q.resolve = resolve; });
      context.signal.throwIfAborted();
      if (q.outcome === "denied") throw new LiveDataError("UNAVAILABLE", "private diagnostic");
      if (q.outcome === "busy") {
        const error = new LiveDataError("RATE_LIMITED", "private diagnostic");
        // Complete all retries within the unrelated inbox's 15-second freshness window.
        error.retryAt = Date.now() + 4_000;
        throw error;
      }
      return (q.outcome === "zero" ? [] : [{ ...row, multisig }]) as DataHookResult<N>;
    },
  };
}
