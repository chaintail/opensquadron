import type { Query, QueryCacheNotifyEvent } from "@tanstack/react-query";
import { AccountModuleError } from "./readError.ts";

export type ReadNotice = {
  mode: "offline" | "saved" | "checking" | "refresh" | "reload" | null;
  countPaused: boolean;
};

function dataRead(q: Query): boolean {
  return q.queryKey[0] === "opensquadron" && q.queryKey[1] === "data";
}

/**
 * One instance per QueryClient. Keep no query keys, addresses or data of our own.
 * An online event is a hint to the existing query machinery, never proof of freshness.
 */
export class InterruptedReads {
  private interrupted = new WeakSet<Query>();
  private checking = new WeakSet<Query>();

  update(event: QueryCacheNotifyEvent, offline: boolean): void {
    const q = event.query;
    if (!dataRead(q) || event.type !== "updated" || !this.interrupted.has(q)) return;
    const action = event.action;
    if (action.type === "fetch" || action.type === "continue") {
      if (!offline) this.checking.add(q);
    } else if (action.type === "success" || action.type === "error") {
      // Ignore a late pre-outage response and any manual cache writes. A terminal
      // failure belongs to the screen's own error and retry policy.
      if (action.type === "error" || (!offline && !action.manual && this.checking.has(q))) {
        this.interrupted.delete(q);
      }
      this.checking.delete(q);
    }
  }

  canRefresh(q: Query): boolean {
    return this.interrupted.has(q) && q.isActive() && q.state.status === "success" &&
      q.state.fetchStatus === "idle";
  }

  notice(queries: readonly Query[], offline: boolean): ReadNotice {
    let reload = false, paused = false, cached = false, refresh = false, checking = false;
    let countPaused = false;
    for (const q of queries) {
      if (!dataRead(q) || !q.getObserversCount()) continue;
      const { fetchStatus, error, status, data } = q.state;
      // Disabled searches can be paused by a manual read. Never start one here.
      if (!q.isActive() && fetchStatus !== "paused") continue;
      if (error instanceof AccountModuleError) {
        reload = true;
        continue;
      }
      if (status === "error" && fetchStatus === "idle") continue;
      if (offline || fetchStatus === "paused") {
        paused = true;
        cached ||= data !== undefined;
        if (data !== undefined || fetchStatus === "fetching") this.interrupted.add(q);
        this.checking.delete(q);
      } else if (!this.interrupted.has(q) || data === undefined) {
        continue;
      } else if (this.canRefresh(q)) {
        refresh = true;
      } else {
        checking = true;
      }
      countPaused ||= q.queryKey[5] === "decisions";
    }
    const mode = reload ? "reload" : paused ? (cached ? "saved" : "offline")
      : refresh ? "refresh" : checking ? "checking" : null;
    return { mode, countPaused };
  }
}
