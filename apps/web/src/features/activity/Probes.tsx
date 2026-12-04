/**
 * Reads that depend on the rows: a price history for each distinct asset and a settlement for each
 * keeper hedge. Hooks cannot be called in a loop, so each read is its own component that renders
 * nothing and hands its result up. The data layer caches by key, so a repeat costs nothing.
 */
import { useEffect } from "react";
import type { PricePoint, Settlement } from "@opensquadron/contracts";
import { usePriceHistory, useSettlement } from "../../data/api/index.ts";

export function PriceProbe({ mint, onPrices }: { mint: string; onPrices: (mint: string, points: readonly PricePoint[] | undefined) => void }) {
  // The longest range: its points reach back furthest, and a point within a day and a half counts as the time.
  const q = usePriceHistory({ mint, range: "1Y" });
  useEffect(() => {
    onPrices(mint, q.data);
  }, [mint, q.data, onPrices]);
  return null;
}

export function SettlementProbe({ multisig, index, onSettlement }: { multisig: string; index: string; onSettlement: (index: string, s: Settlement | null | undefined) => void }) {
  const q = useSettlement({ multisig, index });
  useEffect(() => {
    onSettlement(index, q.data);
  }, [index, q.data, onSettlement]);
  return null;
}
