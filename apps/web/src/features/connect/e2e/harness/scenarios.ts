/**
 * Browser side of the screen specs: the fixture provider with the situations a screen has to
 * show (two squadrons, none, a read that never ends, a read that fails, a refresh that fails).
 * Served by Vite in development only; the specs swap it in for `src/app/devProvider.ts`, so no
 * product file has a switch for it.
 */
import { FIXTURE_MULTISIG, createFixtureData, createFixtureProvider } from "../../../../data/fixture/index.ts";
import type { DataProvider, DataReadContext } from "../../../../data/api/index.ts";
import { STORAGE_KEY } from "../../../../app/settings.ts";
import { LiveDataError } from "../../../../data/live/index.ts";
import { coverageRoster, type CoverageCase } from "../../../squadrons/e2e/coverageRoster.ts";
import { setNotifyClient } from "../../../notifications/client.ts";
import { createFixtureClient } from "../../../notifications/fixtureClient.ts";
import type { DataHookName, DataHookParams, DataHookResult, SquadronListItem } from "@opensquadron/contracts";

/** A second squadron's address (a valid base58 key that is not in the fixture). */
export const SECOND_MULTISIG = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";

export type ListCase = "one" | "two" | "empty" | "never" | "error" | "limited" | "switch" | "missing" | "partial" | "unavailable";

/** How the Telegram link behaves: normal, a test message that is refused, a status read that never ends or fails. */
export type NotifyCase = "ok" | "refusesTest" | "never" | "error" | "off" | "refusesUnlink" | "brokenLink" | "lateChannel";

export interface Scenario {
  list: ListCase;
  coverage?: CoverageCase;
  /** The live provider could check only the 50 newest transaction indexes. */
  recent?: boolean;
  health?: "error" | "pass" | "stop";
  notify?: NotifyCase;
}

declare global {
  interface Window {
    /** Set by a spec to make the next reads fail, to show a refresh that did not work. */
    __scenario?: { failReads: boolean; oldKey?: boolean; release?: () => void; finishChannel?: () => void; rosterRecovered?: boolean;
      pages?: string[]; stopped?: boolean };
  }
}

export function createScenarioProvider(scenario: Scenario): DataProvider {
  const data = createFixtureData();
  const base = createFixtureProvider(data);
  window.__scenario = { failReads: false };

  let offline = scenario.notify === "error";
  setNotifyClient((scope) => {
    const client = createFixtureClient({ scope, linkAfterMs: 2500 });
    if (scenario.notify === "lateChannel") return { ...client, status: async () => {
      await new Promise<void>((resolve) => { window.__scenario!.finishChannel = resolve; });
      return { linked: true, handle: "@late_result" };
    } };
    if (scenario.notify === "never") return { ...client, status: () => new Promise<never>(() => undefined) };
    if (offline) return { ...client, status: async () => { offline = false; throw new Error("Offline"); } };
    if (scenario.notify === "off") return { ...client, status: async () => ({ linked: false, off: true }) };
    if (scenario.notify === "refusesTest") return { ...client, sendTest: async () => ({ delivered: false }) };
    if (scenario.notify === "refusesUnlink") return { ...client, unlink: async () => { throw new Error("Offline"); } };
    if (scenario.notify === "brokenLink") return { ...client, checkLink: async () => { throw new Error("Offline"); } };
    return client;
  });

  const scope = scenario.recent ? { pendingScope: "recent" as const } : {};
  const first: SquadronListItem = {
    multisig: FIXTURE_MULTISIG, name: "Halyard Treasury", threshold: data.snapshot.threshold, memberCount: data.snapshot.members.length,
    navUsd: data.overview.navUsd, pendingCount: 0, health: "ok", ...scope,
  };
  const second: SquadronListItem = {
    multisig: SECOND_MULTISIG, name: "Reserve Crew", threshold: 2, memberCount: 3, navUsd: "4210.55", pendingCount: 1, health: "warn", ...scope,
  };

  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      if (window.__scenario?.failReads) throw new Error("Offline");
      if (scenario.list === "missing") throw new Error("Set a second independent RPC endpoint in Connection settings.");
      if (name === "useSquadrons") {
        if (scenario.coverage) return await coverageRoster(scenario.coverage, context, first, second) as DataHookResult<N>;
        if (scenario.list === "partial" || scenario.list === "unavailable") {
          if (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").network === "devnet") return [] as SquadronListItem[] as DataHookResult<N>;
          if (!window.__scenario?.rosterRecovered) {
            if (!context.unavailableSquadron || scenario.list === "unavailable") throw new Error("Roster unavailable");
            context.unavailableSquadron(SECOND_MULTISIG);
            return [first] as SquadronListItem[] as DataHookResult<N>;
          }
        }
        if (scenario.list === "switch" && window.__scenario) {
          const state = window.__scenario;
          if (!state.oldKey) return [second] as SquadronListItem[] as DataHookResult<N>;
          // This transport intentionally ignores aborts. Simulate a response arriving after a key change.
          await new Promise<void>((resolve) => { state.release = resolve; });
          return [first] as SquadronListItem[] as DataHookResult<N>;
        }
        if (scenario.list === "never") return new Promise<never>((_, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason)));
        if (scenario.list === "limited") throw Object.assign(new LiveDataError("RATE_LIMITED", "Server read failed (429)"), { retryAt: Date.now() + 3_000 });
        if (scenario.list === "error") throw new Error("Offline");
        const list = scenario.list === "empty" ? [] : scenario.list === "one" ? [first] : [first, second];
        return list as DataHookResult<N>;
      }
      const multisig = (params as { multisig?: string }).multisig;
      if (name === "useHealth" && scenario.health) {
        if (scenario.health === "error") throw new Error("Health unavailable");
        return [{ check: "health", verdict: scenario.health, title: "Check", inputs: {}, sources: [] }] as DataHookResult<N>;
      }
      if (name === "useOverview" && scenario.recent && multisig === FIXTURE_MULTISIG) {
        return { ...data.overview, pendingCount: first.pendingCount, ...scope } as DataHookResult<N>;
      }
      if (multisig === SECOND_MULTISIG) {
        const snapshot = { ...data.snapshot, multisig: SECOND_MULTISIG, threshold: 2, members: [...data.snapshot.members, data.snapshot.members[0]!].slice(0, 3), vaults: data.snapshot.vaults.slice(0, 1) };
        if (name === "useSquadron") return snapshot as DataHookResult<N>;
        if (name === "useOverview") return { ...data.overview, snapshot, navUsd: "4210.55", pendingCount: second.pendingCount, ...scope } as DataHookResult<N>;
        if (name === "useHealth") return [{ check: "health", verdict: "review", title: "Check", inputs: {}, sources: [] }] as DataHookResult<N>;
      }
      return base.read(name, params, context);
    },
  };
}
