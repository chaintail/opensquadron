/** Browser acceptance driver, outside the production entry's import graph. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createVenueRegistry } from "@opensquadron/venues";
import { DataProviderRoot, useSquadron, useProposals, useBalances, useSquadrons } from "../api/hooks.ts";
import { createLiveProvider } from "./index.ts";

declare global {
  interface Window {
    liveProbe: { start(multisig: string): void; states: Record<string, { status: string; data?: unknown; error?: string }> };
  }
}
window.liveProbe = {
  states: {},
  start(multisig) {
    const provider = createLiveProvider({ squadrons: [multisig], rpcEndpoints: ["https://rpc-a.test", "https://rpc-b.test"],
      venues: createVenueRegistry({ venues: [], readGateFile: async () => null }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const results = { squadron: useSquadron({ multisig }), proposals: useProposals({ multisig }), balances: useBalances({ multisig }), list: useSquadrons() };
      window.liveProbe.states = Object.fromEntries(Object.entries(results).map(([name, value]) => [name, {
        status: value.status, data: value.data, error: value.error?.message,
      }]));
      return null;
    }
    createRoot(document.getElementById("root")!).render(createElement(QueryClientProvider, { client },
      createElement(DataProviderRoot, { provider, children: createElement(Probe) })));
  },
};
