import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@opensquadron/ui-web";
import type { PersonalQueue } from "./attention.ts";
import { rateLimit } from "./readError.ts";
import { ReadErrorText } from "./ReadErrorText.tsx";

/** Keep the entire link as the hit target, even on a narrow tab. */
export function queueHint(queue?: PersonalQueue | null) {
  if (!queue) return undefined;
  switch (queue.state) {
    case "checking": return { label: "checking your personal count", desktop: "Checking", phone: "…" };
    case "retrying": return { label: "retrying your personal count", desktop: "Retrying", phone: "↻" };
    case "paused": return { label: "personal count paused", desktop: "Paused", phone: "Ⅱ" };
    case "unavailable": return { label: "personal count unavailable", desktop: "Unavailable", phone: "?" };
    case "known": {
      const { count, refreshing } = queue;
      const label = count === 0 ? "no proposals need your attention"
        : `${count} ${count === 1 ? "proposal needs" : "proposals need"} your attention`;
      const text = count ? String(count) : "";
      return { label: label + (refreshing ? ", refreshing" : ""), desktop: text, phone: text };
    }
  }
}

type Issue = Exclude<PersonalQueue, { state: "known" }>;

/** Only the proposal list offers another strict read. Paging the list has its own retry. */
export function QueueStatus({ queue, retry }: { queue: Issue; retry: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const limit = rateLimit(queue.error);
  const until = limit?.retryAt ?? 0;
  const [now, setNow] = useState(Date.now);
  const busy = queue.state === "retrying";
  const paused = queue.state === "paused";
  const blocked = paused || busy || until > now;
  useEffect(() => {
    if (busy || paused || until <= now) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, until - Date.now())));
    return () => clearTimeout(id);
  }, [busy, paused, until, now]);
  // The retry disappears when the count recovers. Keep keyboard focus in the list.
  useLayoutEffect(() => {
    const node = box.current;
    return () => {
      if (node?.contains(document.activeElement)) node.closest("main")?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div className="os-queue-status os-t-body-small" ref={box} data-testid="queue-status">
      <div>
        <div role="status">
          {paused ? "Reconnect to check which proposals need your attention."
            : busy ? "Checking again for proposals that need your attention."
            : "Couldn’t count the proposals that need your attention."}
        </div>
        {limit && !paused && <ReadErrorText error={queue.error} retrying={busy} fallback={null} />}
      </div>
      {!paused && <Button small loading={busy} aria-disabled={blocked}
        onClick={() => { if (!blocked && Date.now() >= until) retry(); }}>Retry count</Button>}
    </div>
  );
}
