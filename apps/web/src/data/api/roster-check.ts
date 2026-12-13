/** In-memory browser driver for the owner-scoped roster observer. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createFixtureData, createFixtureProvider } from "../fixture/index.ts";
import { DataProviderRoot, useAvailableSquadrons } from "./hooks.ts";
import type { DataProvider } from "./provider.ts";
import type { RosterOwner } from "./roster.ts";

const root = createRoot(document.getElementById("root")!);
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
const people = createFixtureData().snapshot.members;
interface Bridge {
  calls: string[];
  aborted: number;
  leaks: number;
  mount(person: number, source: number): void;
  finish(): void;
  oldAdvance(): void;
  roster?: ReturnType<typeof useAvailableSquadrons>;
}
declare global { interface Window { rosterGate: Bridge } }
const bridge: Bridge = {
  calls: [], aborted: 0, leaks: 0, finish() {}, oldAdvance() {},
  mount(person, source) {
    const owner: RosterOwner = { mode: "wallet", key: people[person]!.key };
    bridge.oldAdvance = bridge.roster?.advance ?? (() => {});
    root.render(createElement(QueryClientProvider, { client },
      createElement(DataProviderRoot, { provider: providers[source]!, children:
        [0, 1].map(i => createElement(Observer, { key: i, owner, source, primary: i === 0 })),
      })));
  },
};
window.rosterGate = bridge;

function reader(source: number): DataProvider {
  const first = createFixtureData();
  first.snapshot.threshold = source + 1;
  const later = createFixtureData();
  later.snapshot.multisig = people[2]!.key;
  const initial = createFixtureProvider(first);
  const extra = createFixtureProvider(later);
  return {
    async read(name, params, context) {
      const { request, expected, report, progress } = context.discovery!;
      const owner = expected!;
      bridge.calls.push(request.kind);
      if (request.kind === "initial") {
        report({ owner, window: { start: 0, next: 20, end: 20, limit: 512, pageSize: 20 } });
        return initial.read(name, params, context);
      }
      if (request.kind === "recheck") {
        report(request.previous);
        return initial.read(name, params, context);
      }
      const start = request.previous.window!.next;
      const window = { start, next: start + 1, end: start + 20, limit: 512, pageSize: 20 };
      progress(window);
      // Model an adapter that resolves even after the caller cancelled.
      await new Promise<void>(resolve => {
        bridge.finish = resolve;
        context.signal.addEventListener("abort", () => { bridge.aborted++; }, { once: true });
      });
      report({ owner, window: { ...window, next: window.end } });
      return extra.read(name, params, { signal: new AbortController().signal });
    },
  };
}
const providers = [reader(0), reader(1)];

function Observer({ owner, source, primary }: { owner: RosterOwner; source: number; primary: boolean }) {
  const roster = useAvailableSquadrons({ owner });
  if (roster.search && (roster.search.owner.key !== owner.key || roster.data?.[0]?.threshold !== source + 1)) bridge.leaks++;
  if (primary) bridge.roster = roster;
  return null;
}
