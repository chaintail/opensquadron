import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { rateLimit, rateLimitWords } from "./readError.ts";

/** The screen's own line, or the rate-limit words with a countdown that updates each second. */
export function ReadErrorText({ error, fallback, retrying = false }: { error: unknown; fallback: ReactNode; retrying?: boolean }): ReactNode {
  const limit = rateLimit(error);
  const until = limit?.retryAt ?? null;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === null) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  return limit ? rateLimitWords(limit, retrying, now) : fallback;
}
