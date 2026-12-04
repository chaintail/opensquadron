/**
 * The monthly spend a person sets on S21, kept on this device per squadron. Runway is computed in the
 * browser from it and the liquid reserves; the server never sees it.
 */
import { useCallback, useState } from "react";
import type { Exact } from "@opensquadron/contracts";
import { parseSpend } from "./model.ts";

const KEY = (multisig: string) => `opensquadron.risk.spend.${multisig}`;

export function readSpend(multisig: string): Exact | null {
  try {
    const raw = window.localStorage.getItem(KEY(multisig));
    return raw === null ? null : parseSpend(raw);
  } catch {
    return null;
  }
}

function writeSpend(multisig: string, value: Exact | null): void {
  try {
    if (value === null) window.localStorage.removeItem(KEY(multisig));
    else window.localStorage.setItem(KEY(multisig), value);
  } catch {
    // Storage may be closed (private mode): the spend then lasts until the page closes.
  }
}

/** The spend for a squadron: the saved one, else the report's own. */
export function useSpend(multisig: string, reported: Exact | undefined): { spend: Exact | undefined; save: (value: Exact | null) => void } {
  const [saved, setSaved] = useState<{ multisig: string; value: Exact | null }>(() => ({ multisig, value: readSpend(multisig) }));
  const current = saved.multisig === multisig ? saved.value : readSpend(multisig);
  const save = useCallback(
    (value: Exact | null) => {
      writeSpend(multisig, value);
      setSaved({ multisig, value });
    },
    [multisig],
  );
  return { spend: current ?? reported, save };
}
