import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LabelConflict, legacyLabels, readLabels, writeLabel } from "./model.ts";
import type { ActivityRow } from "./model.ts";

function storage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

/** The page remounts on account, network or squadron change. Never use an edit from the old page. */
export function useLabels(scope: string, multisig: string) {
  const [labels, setLabels] = useState(() => readLabels(scope, storage()));
  const [labeling, setLabeling] = useState<ActivityRow | null>(null);
  const edit = useRef<ActivityRow | null>(null);
  useLayoutEffect(() => {
    edit.current = labeling;
    return () => { edit.current = null; };
  }, [labeling]);
  useEffect(() => {
    const refresh = (event?: StorageEvent) => {
      if (!event?.key || event.key === scope) setLabels(readLabels(scope, storage()));
    };
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [scope]);
  const saveLabel = useCallback(async (text: string): Promise<string | null> => {
    if (!labeling) return null;
    const save = () => {
      if (edit.current !== labeling) return;
      setLabels(writeLabel(scope, labeling.index, text, storage(), labeling.label));
      setLabeling(null);
    };
    try {
      if (navigator.locks) await navigator.locks.request(scope, save);
      else save();
      return null;
    } catch (error) {
      if (error instanceof LabelConflict) {
        setLabels(readLabels(scope, storage()));
        return "This label changed in another tab. Close and reopen it to see the latest version.";
      }
      return "Couldn’t save this label. Check storage permissions and space on this device, then try again.";
    }
  }, [labeling, scope]);
  const legacy = labeling && !labeling.label ? legacyLabels(multisig, storage())[labeling.index] : undefined;
  return { labels, labeling, setLabeling, saveLabel, legacy };
}
