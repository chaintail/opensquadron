/**
 * Browser side of the screen specs: the fixture provider with the situations a screen has to
 * show (two squadrons, none, a read that never ends, a read that fails, a refresh that fails).
 * Served by Vite in development only; the specs swap it in for `src/app/devProvider.ts`, so no
 * product file has a switch for it.
 */
import { FIXTURE_MULTISIG, createFixtureData, createFixtureProvider } from "../../../../data/fixture/index.ts";
import type { DataProvider } from "../../../../data/api/index.ts";
import { setNotifyClient } from "../../../notifications/client.ts";
import { createFixtureClient } from "../../../notifications/fixtureClient.ts";
import type { DataHookName, DataHookParams, DataHookResult, SquadronListItem } from "@opensquadron/contracts";

/** A second squadron's address (a valid base58 key that is not in the fixture). */
export const SECOND_MULTISIG = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";

export type ListCase = "one" | "two" | "empty" | "never" | "error";

/** How the Telegram link behaves: normal, a test message that is refused, a status read that never ends or fails. */
export type NotifyCase = "ok" | "refusesTest" | "never" | "error";

export interface Scenario {
  list: ListCase;
  notify?: NotifyCase;
}

declare global {
  interface Window {
    /** Set by a spec to make the next reads fail, to show a refresh that did not work. */
    __scenario?: { failReads: boolean };
  }
}

export function createScenarioProvider(scenario: Scenario): DataProvider {
  const data = createFixtureData();
  const base = createFixtureProvider(data);
  window.__scenario = { failReads: false };

  const client = createFixtureClient({ linkAfterMs: 2500 });
  const never = <T,>() => new Promise<T>(() => undefined);
  if (scenario.notify === "never") setNotifyClient({ ...client, status: () => never() });
  else if (scenario.notify === "error") setNotifyClient({ ...client, status: async () => { throw new Error("Offline"); } });
  else if (scenario.notify === "refusesTest") setNotifyClient({ ...client, sendTest: async () => ({ delivered: false }) });

  const first: SquadronListItem = {
    multisig: FIXTURE_MULTISIG, name: "Halyard Treasury", threshold: data.snapshot.threshold, memberCount: data.snapshot.members.length,
    navUsd: data.overview.navUsd, pendingCount: 0, health: "ok",
  };
  const second: SquadronListItem = {
    multisig: SECOND_MULTISIG, name: "Reserve Crew", threshold: 2, memberCount: 3, navUsd: "4210.55", pendingCount: 1, health: "warn",
  };

  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: { signal: AbortSignal }): Promise<DataHookResult<N>> {
      if (window.__scenario?.failReads) throw new Error("Offline");
      if (name === "useSquadrons") {
        if (scenario.list === "never") return new Promise<never>((_, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason)));
        if (scenario.list === "error") throw new Error("Offline");
        const list = scenario.list === "empty" ? [] : scenario.list === "one" ? [first] : [first, second];
        return list as DataHookResult<N>;
      }
      const multisig = (params as { multisig?: string }).multisig;
      if (multisig === SECOND_MULTISIG) {
        const snapshot = { ...data.snapshot, multisig: SECOND_MULTISIG, threshold: 2, members: [...data.snapshot.members, data.snapshot.members[0]!].slice(0, 3), vaults: data.snapshot.vaults.slice(0, 1) };
        if (name === "useSquadron") return snapshot as DataHookResult<N>;
        if (name === "useOverview") return { ...data.overview, snapshot, navUsd: "4210.55", pendingCount: 1 } as DataHookResult<N>;
        if (name === "useHealth") return [{ check: "health", verdict: "review", title: "Check", inputs: {}, sources: [] }] as DataHookResult<N>;
      }
      return base.read(name, params, context);
    },
  };
}
