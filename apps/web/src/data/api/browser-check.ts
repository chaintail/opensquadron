/** Browser-only acceptance driver, bundled in memory by hooks.test.ts. */
import { createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { DATA_HOOK_NAMES } from "@opensquadron/contracts";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import * as hooks from "./hooks.ts";
import type { DataProvider } from "./provider.ts";
import { createFixtureData, FIXTURE_MULTISIG } from "../fixture/data.ts";
import { createFixtureProvider } from "../fixture/provider.ts";
import { fixtureParams } from "../fixture/cases.ts";

type Params = { [N in DataHookName]: DataHookParams<N> };
type HookTable = { [N in DataHookName]: (params: DataHookParams<N>, options?: hooks.DataHookOptions) => UseQueryResult<DataHookResult<N>, Error> };
const hookTable: HookTable = hooks;
type Kind = "fixture" | "changed" | "failing" | "waiting";
export interface BrowserBridge {
  states: Partial<Record<DataHookName, { status: string; fetchStatus: string; data?: unknown; error: string | null }>>;
  calls: Record<Kind, number>;
  aborted: number;
  mount(kind: Kind, overrides?: Partial<Params>, enabled?: boolean): void;
  mountRange(kind: Kind): void;
  range?: ReturnType<typeof hooks.useReadActivityRange>;
  group?: ReturnType<typeof hooks.useReadActivityGroup>;
  previous?: ReturnType<typeof hooks.useReadActivityRange>;
  versions: number;
  renders: number;
  release(): void;
}
declare global { interface Window { web02a: BrowserBridge } }

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
const base = createFixtureProvider();
const altered = createFixtureData();
altered.snapshot.threshold = 3;
altered.proposals[0]!.read.match = false;
const other = createFixtureProvider(altered);
let release: () => void = () => {};
const waiting = new Promise<void>(resolve => { release = resolve; });
const root = createRoot(document.getElementById("root")!);
const bridge: BrowserBridge = {
  states: {}, calls: { fixture: 0, changed: 0, failing: 0, waiting: 0 }, aborted: 0,
  release: () => release(),
  versions: 0, renders: 0,
  mountRange(kind) {
    root.render(createElement(hooks.DataProviderRoot, { provider: providers[kind], children: createElement(RangeProbe) }));
  },
  mount(kind, overrides = {}, enabled = true) {
    bridge.states = {};
    const params = { ...fixtureParams, ...overrides };
    root.render(createElement(QueryClientProvider, { client },
      createElement(hooks.DataProviderRoot, { provider: providers[kind], children:
        DATA_HOOK_NAMES.map(name => createElement(Probe, { key: name, name, params: params[name], enabled })),
      }),
    ));
  },
};
window.web02a = bridge;

function tracked(kind: Kind): DataProvider {
  return {
    async read(name, params, context) {
      bridge.calls[kind]++;
      if (kind === "failing") throw new Error("Read source unavailable");
      if (kind === "waiting") {
        await new Promise<void>((resolve, reject) => {
          const abort = () => { bridge.aborted++; reject(context.signal.reason); };
          context.signal.addEventListener("abort", abort, { once: true });
          waiting.then(() => { context.signal.removeEventListener("abort", abort); resolve(); });
        });
      }
      if (context.archiveRange && name === "useProposals") {
        const { from, to, highest, report } = context.archiveRange;
        report({ from, to, highest, multisig: FIXTURE_MULTISIG, checked: 1, retained: [],
          endpoints: ["https://primary.test", "https://independent.test"] });
        return [] as never;
      }
      return (kind === "changed" ? other : base).read(name, params, context);
    },
  };
}
const providers = { fixture: tracked("fixture"), changed: tracked("changed"), failing: tracked("failing"), waiting: tracked("waiting") };

function Probe<N extends DataHookName>({ name, params, enabled }: { name: N; params: DataHookParams<N>; enabled: boolean }) {
  const useHook = hookTable[name];
  const result = useHook(params, { enabled });
  useEffect(() => {
    bridge.states[name] = { status: result.status, fetchStatus: result.fetchStatus, data: result.data, error: result.error?.message ?? null };
  });
  return null;
}

function RangeProbe() {
  const range = hooks.useReadActivityRange();
  const group = hooks.useReadActivityGroup();
  useEffect(() => {
    bridge.renders++;
    if (bridge.range !== range || bridge.group !== group) {
      bridge.group = group;
      bridge.previous = bridge.range;
      bridge.range = range;
      bridge.versions++;
    }
  });
  return null;
}

// Keep the selected multisig visible to the Node driver without duplicating an address.
document.documentElement.dataset.multisig = FIXTURE_MULTISIG;
