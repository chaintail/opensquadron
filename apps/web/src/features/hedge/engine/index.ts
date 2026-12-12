/**
 * Picks the engine the way main.tsx picks the data provider: development builds run on the local
 * chain, release builds on the live venue. The local module loads behind `import.meta.env.DEV`, so
 * a release bundle never contains it. Both load on demand, with the signing modules they need.
 */
import { useEffect, useState } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { useSettings } from "../../../app/index.ts";
import type { HedgeEngine } from "./types.ts";

export type { HedgeEngine } from "./types.ts";

export function useHedgeEngine(snapshot: SquadronSnapshot | undefined): HedgeEngine | null {
  const { pair } = useSettings();
  const [engine, setEngine] = useState<{ key: string; value: HedgeEngine } | null>(null);
  const multisig = snapshot?.multisig;
  const endpoints = pair.ok ? pair.pair : null;
  const a = endpoints?.[0] ?? null;
  const b = endpoints?.[1] ?? null;
  const key = JSON.stringify([multisig, a, b]);
  useEffect(() => {
    if (!snapshot) return;
    let live = true;
    if (import.meta.env.DEV) {
      void import("./dev.ts").then((m) => {
        if (live) setEngine({ key, value: m.createFixtureEngine(snapshot) });
      });
    } else {
      void import("./live.ts").then((m) => {
        if (live) setEngine({ key, value: m.createLiveEngine(a !== null && b !== null ? [a, b] : null) });
      });
    }
    return () => {
      live = false;
    };
    // The engine follows the squadron and the endpoint pair, not every snapshot refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return engine?.key === key ? engine.value : null;
}
