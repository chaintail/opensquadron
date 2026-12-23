/**
 * Reads that depend on the rows: a settlement for each keeper hedge. Hooks cannot be called in a loop, so each read is its own component that renders
 * nothing and hands its result up. The data layer caches by key, so a repeat costs nothing.
 */
import { useEffect } from "react";
import type { Settlement } from "@opensquadron/contracts";
import { useSettlement } from "../../data/api/index.ts";

export function SettlementProbe({ multisig, index, onSettlement }: { multisig: string; index: string; onSettlement: (index: string, s: Settlement | null | undefined) => void }) {
  const q = useSettlement({ multisig, index });
  useEffect(() => {
    onSettlement(index, q.data);
  }, [index, q.data, onSettlement]);
  return null;
}
