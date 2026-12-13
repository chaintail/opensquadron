import type { SquadronListItem } from "@opensquadron/contracts";
import type { DataReadContext } from "../../../data/api/index.ts";

export type CoverageCase = "empty" | "self" | "member" | "hold" | "bounded" | "interrupt";

/** Deterministic index and watch failures. The browser still runs the actual roster hook. */
export async function coverageRoster(mode: CoverageCase, { discovery, signal }: DataReadContext,
  first: SquadronListItem, second: SquadronListItem): Promise<SquadronListItem[]> {
  const owner = discovery?.expected;
  if (!discovery || !owner) return [];
  // Mirror the deferred provider's abort check before the first request. A
  // wallet transition resets observers during the same React commit.
  await Promise.resolve();
  signal.throwIfAborted();
  const state = window.__scenario!;
  const { request } = discovery;
  const log = state.pages ??= [];
  log.push(request.kind);
  if (request.kind === "recheck") {
    discovery.report(request.previous);
    return [first, second].filter(row => request.addresses.includes(row.multisig));
  }
  const pageSize = mode === "bounded" ? 6 : 20;
  const limit = mode === "bounded" ? 10 : 512;
  const start = request.kind === "initial" ? 0 : request.previous.window!.next;
  const end = Math.min(limit, (Math.floor(start / pageSize) + 1) * pageSize);
  const page = { start, next: end, end, pageSize, limit };
  const direct = owner.mode === "watch" ? { direct: owner.key === first.multisig ? "matched" as const : "absent" as const } : {};
  const error = new Error("RPC upstream private message");
  if (mode === "self") {
    if (request.kind === "initial") {
      discovery.report({ owner, directError: error, window: page });
      return [];
    }
    discovery.report({ owner, ...direct, window: request.previous.window });
    return [first];
  }
  if (mode === "member" && request.kind === "initial") {
    discovery.report({ owner, ...direct, memberError: error, window: { ...page, next: 3 } });
    return [first];
  }
  if (request.kind === "next" && mode === "hold") {
    discovery.progress({ ...page, next: start + 2 });
    await new Promise<void>((resolve, reject) => {
      state.release = resolve;
      signal.addEventListener("abort", () => { state.stopped = true; reject(signal.reason); }, { once: true });
    });
  }
  if (request.kind === "next" && mode === "interrupt") {
    discovery.report({ owner, ...direct, memberError: error, window: { ...page, next: start + 3 } });
    return [];
  }
  discovery.report({ owner, ...direct, window: page });
  return request.kind !== "initial" ? [second] : mode === "empty" || mode === "bounded" ? [] : [first];
}
