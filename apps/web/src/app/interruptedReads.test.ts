import { test } from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { InterruptedReads } from "./interruptedReads.ts";
import { AccountModuleError, rereadDelay, retryRead } from "./readError.ts";

const decisions = ["opensquadron", "data", 1, "useProposals", {}, "decisions"];

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const reads = new InterruptedReads();
  const cache = client.getQueryCache();
  let offline = false;
  cache.subscribe(event => reads.update(event, offline));
  function notice(outage = offline) {
    offline = outage;
    return reads.notice(cache.getAll(), offline);
  }
  const refresh = () => client.refetchQueries({ type: "active", predicate: q => reads.canRefresh(q) }, { cancelRefetch: false });
  return { client, notice, refresh };
}

test("only active, successful data reads can be refreshed after a disconnect", async () => {
  const { client, notice, refresh } = setup();
  const seen: string[] = [];
  for (const [name, key, enabled] of [
    ["count", decisions, true],
    ["disabled", [...decisions, "member-search"], false],
    ["inactive", [...decisions, "archive"], true],
    ["other", ["opensquadron", "wallet"], true],
  ] as const) {
    const query = new QueryObserver(client, { enabled, initialData: 0, queryKey: key, queryFn: async () => seen.push(name) });
    const stop = query.subscribe(() => {});
    if (name === "inactive") stop();
  }
  assert.deepEqual(notice(true), { mode: "saved", countPaused: true });
  assert.deepEqual(notice(false), { mode: "refresh", countPaused: true });
  assert.deepEqual(seen, []);
  await Promise.all([refresh(), refresh()]);
  assert.deepEqual(seen, ["count"]);
  assert.deepEqual(notice(), { mode: null, countPaused: false });
  client.clear();
});

test("late responses and local cache writes are not new checks, and refresh never duplicates an in-flight read", async () => {
  const { client, notice, refresh } = setup();
  const control = Promise.withResolvers<number>();
  let count = 0;
  const observer = new QueryObserver(client, { queryKey: decisions, initialData: 4,
    queryFn: async () => ++count === 1 ? control.promise : 7 });
  observer.subscribe(() => {});
  const late = observer.refetch();
  assert.equal(notice(true).mode, "saved");
  assert.equal(notice(false).mode, "checking");
  await refresh();
  assert.equal(count, 1);
  control.resolve(5);
  await late;
  assert.equal(notice().mode, "refresh");
  client.setQueryData(decisions, 6);
  assert.equal(notice().mode, "refresh");
  await refresh();
  assert.equal(notice().mode, null);
  assert.equal(client.getQueryData(decisions), 7);
  client.clear();
});

test("errors keep their own retry policy and an unobserved cache has no banner", async () => {
  const { client, notice, refresh } = setup();
  let attempts = 0;
  const observer = new QueryObserver(client, { queryKey: decisions, initialData: 0,
    queryFn: async () => { attempts++; throw new Error("denied"); } });
  const stop = observer.subscribe(() => {});
  assert.equal(notice(true).mode, "saved");
  assert.equal(notice(false).mode, "refresh");
  await refresh();
  assert.equal(notice().mode, null);
  await refresh();
  assert.equal(attempts, 1);
  stop();
  assert.equal(notice(true).mode, null);
  client.clear();
});

test("a missing account module asks for a document reload instead of retrying the import", async () => {
  const { client, notice, refresh } = setup();
  const error = new AccountModuleError();
  let attempts = 0;
  const observer = new QueryObserver(client, { queryKey: decisions, initialData: 0,
    queryFn: async () => { attempts++; throw error; } });
  observer.subscribe(() => {});
  await observer.refetch();
  assert.equal(notice().mode, "reload");
  assert.equal(retryRead(0, error), false);
  assert.equal(rereadDelay({ state: client.getQueryState(decisions)! }), false);
  await refresh();
  assert.equal(attempts, 1);
  client.clear();
});
