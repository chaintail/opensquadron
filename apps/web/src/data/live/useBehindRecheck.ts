/** React binding for `watchBehindRecheck`: re-checks while a read is waiting on a lagging endpoint. */
import { useEffect, useRef } from "react";
import { watchBehindRecheck } from "./behind.ts";
import type { BehindRecheckPage } from "./behind.ts";

const browserPage: BehindRecheckPage = {
  hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  listen(wake) {
    if (typeof document === "undefined" || typeof window === "undefined") return () => undefined;
    const onVisible = () => {
      if (document.visibilityState !== "hidden") wake();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", wake);
    };
  },
};

export function useBehindRecheck(active: boolean, refetch: () => Promise<unknown> | unknown): void {
  const latest = useRef(refetch);
  latest.current = refetch;
  useEffect(() => {
    if (!active) return undefined;
    return watchBehindRecheck(() => latest.current(), browserPage);
  }, [active]);
}
