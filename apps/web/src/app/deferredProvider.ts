import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import type { DataProvider, DataReadContext } from "../data/api/provider.ts";
import { abortable } from "../data/live/errors.ts";
import { unavailablePair } from "../data/live/pair.ts";
import { endpointPair, type Settings } from "./settings.ts";

type Factory = typeof import("./liveProvider.ts").createStartupProvider;
const loadProvider = () => import("./liveProvider.ts").then(module => module.createStartupProvider);

/** Keep the initial page independent of chain decoders. Each provider owns
 * its own settings snapshot, current member callback and pending import. */
export function createDeferredProvider(settings: Settings, watching: string | null, member: () => string | null,
  load: () => Promise<Factory> = loadProvider): DataProvider {
  const saved = { ...settings };
  const pair = endpointPair(saved);
  if (!pair.ok) return unavailablePair(pair);

  let pending: Promise<DataProvider> | undefined;
  const prepare = async () => {
    const factory = await load().catch(() => {
      throw new Error("Couldn’t load account data. Check your connection and reload the page.");
    });
    return factory(saved, watching, member);
  };
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      const { signal } = context;
      signal.throwIfAborted();
      const discovery = name === "useSquadrons";
      const key = discovery ? watching ?? member() : null;
      // keySquadrons returns an empty list without making requests in this case.
      if (discovery && key === null) {
        const empty: DataHookResult<"useSquadrons"> = [];
        return empty as DataHookResult<N>;
      }
      const request = structuredClone(params);
      const check = () => {
        signal.throwIfAborted();
        if (discovery && (watching ?? member()) !== key) throw new DOMException("Member changed", "AbortError");
      };
      return abortable(signal, async () => {
        check();
        pending ??= prepare().catch(error => {
          pending = undefined;
          throw error;
        });
        const provider = await pending;
        check();
        const result = await provider.read(name, request, context);
        check();
        return result;
      });
    },
  };
}
