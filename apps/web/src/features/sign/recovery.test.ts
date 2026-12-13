/** Public placeholders and offline JSON-RPC replies. No signers or transactions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GENESIS_HASH } from "../../app/cluster.ts";
import { defaultSettings } from "../../app/settings.ts";
import {
  DEFAULT_TOMBSTONE_TTL_MS, PendingStore, pendingExecuteStorageKey, pendingExecuteTombstoneStorageKey,
  pendingStorageKey, pendingTombstoneStorageKey,
  type PendingEntry, type PersistedPendingRecord, type WebLockManager,
} from "./pending.ts";
import { checkSavedAction } from "./reconcile.ts";
import { signingReceipts, proposalNumber, EXECUTION_HINTS } from "./recovery.ts";

const multisig = "SysvarC1ock11111111111111111111111111111111";
const signer = "Sysvar1111111111111111111111111111111111111";
const other = "11111111111111111111111111111111";
const scope = { network: "mainnet-beta", multisig, signer } as const;
const signed = pendingStorageKey(multisig, signer);
const executed = (index: string) => pendingExecuteStorageKey(multisig, index);
const settings = { ...defaultSettings({ serverUrl: "" }), rpcPrimary: "https://one.example", rpcSecondary: "https://two.example" };
const sig = (digit: string) => "1".repeat(63) + digit;
const vote: PersistedPendingRecord = {
  ...scope, v: 1, index: "9007199254740993", action: "approve", createdAt: 123, signature: sig("2"), lastValidBlockHeight: 400,
};
const combined: PersistedPendingRecord = { ...vote, action: "approveAndExecute", signature: sig("3"), index: "7", createdAt: 412 };
const execution: PersistedPendingRecord = { ...vote, action: "execute", signature: sig("4"), index: "11" };

function local(locks: WebLockManager | null = null) {
  const data = new Map<string, string>();
  const reads = new Set<string>();
  const writes: string[] = [];
  const storage = {
    getItem(key: string) { reads.add(key); return data.get(key) ?? null; },
    setItem(key: string, value: string) { writes.push(key); data.set(key, value); },
    removeItem(key: string) { writes.push(key); data.delete(key); },
  };
  const store = new PendingStore({ storage, locks });
  const put = (key: string, ...values: unknown[]) => data.set(key, JSON.stringify(values));
  return { data, reads, writes, store, put, storage };
}

test("only the connected member, network, squadron and exact execution numbers are read", () => {
  const { data, reads, writes, store, put } = local();
  put(signed, vote, combined, { ...vote, signature: sig("6"), index: "4", network: "devnet" });
  put(executed(combined.index), combined);
  put(executed(execution.index), execution);
  put(executed("12"), { ...execution, index: "12", signer: other });
  data.set(pendingStorageKey(multisig, other), "unrelated");
  assert.deepEqual(signingReceipts(scope, ["invalid", "11", "12", "12"], store), {
    records: [combined, vote, execution], legacy: false, damaged: false, unavailable: false,
  });
  assert.deepEqual(reads, new Set([
    signed, pendingTombstoneStorageKey(multisig, signer),
    ...["7", "11", "12"].flatMap(index => [executed(index), pendingExecuteTombstoneStorageKey(multisig, index)]),
  ]));
  assert.equal(writes.length, 0);
  assert.deepEqual(signingReceipts(scope, [], store).records, [combined, vote]);
  assert.deepEqual(signingReceipts({ ...scope, multisig: other }, ["11"], store).records, []);
});

test("bounded hints, canonical positive u64 and denied storage", () => {
  for (const index of ["0", "-1", "+2", "03", "4.5", "4 ", "18446744073709551616", "2".repeat(600)]) {
    assert.equal(proposalNumber(index), false);
  }
  assert.equal(proposalNumber("18446744073709551615"), true);
  const { store, reads } = local();
  signingReceipts(scope, Array.from({ length: 2000 }, (_, i) => String(i + 1)), store);
  assert.equal(reads.size, 2 + EXECUTION_HINTS * 2);
  reads.clear();
  signingReceipts({ ...scope, signer: "wrong" }, ["1"], store);
  assert.equal(reads.size, 0);
  assert.equal(signingReceipts(scope, [], new PendingStore({ storage: null })).unavailable, true);
});

test("keep legacy receipts local and reject damaged lists, foreign fields and wrong scopes", () => {
  const { store, data, writes, put } = local();
  put(signed, { ...vote, network: undefined });
  assert.deepEqual(signingReceipts(scope, [], store), { records: [], legacy: true, unavailable: false, damaged: false });
  for (const item of [{ ...vote, signer: other }, { ...vote, index: "01" }, { ...vote, signature: "1".repeat(64) },
    { ...vote, network: "unknown" }, { ...vote, extra: "private" }, { ...vote, lastValidBlockHeight: 0 }, execution]) {
    put(signed, item);
    assert.equal(signingReceipts(scope, [], store).damaged, true);
  }
  for (const raw of ["{", " ".repeat(32_769), JSON.stringify(Array(65).fill(vote))]) {
    data.set(signed, raw);
    assert.equal(signingReceipts(scope, [], store).damaged, true);
  }
  assert.equal(writes.length, 0);
});

test("combined copies stay one decision, block mismatches and respect settlement markers", () => {
  const { store, writes, put, data } = local();
  put(signed, combined, vote);
  assert.deepEqual(signingReceipts(scope, [], store).records, [combined, vote]);
  for (const patch of [{ signature: sig("5") }, { createdAt: 500 }, { lastValidBlockHeight: 600 }, { signer: other }, { network: "devnet" }]) {
    put(executed(combined.index), { ...combined, ...patch });
    assert.deepEqual(signingReceipts(scope, [], store), { records: [vote], legacy: false, damaged: true, unavailable: false });
  }
  data.delete(executed(combined.index));
  const key = pendingExecuteTombstoneStorageKey(multisig, combined.index);
  const { network, lastValidBlockHeight, createdAt, ...identity } = combined;
  put(key, { ...identity, settledAt: 500, outcome: "confirmed" });
  assert.deepEqual(signingReceipts(scope, [], store, 700).records, [vote]);
  assert.deepEqual(signingReceipts(scope, [], store, 500 + DEFAULT_TOMBSTONE_TTL_MS).records, [combined, vote]);
  data.set(key, "{");
  assert.equal(signingReceipts(scope, [], store).damaged, true);
  assert.equal(writes.length, 0);
});

type Status = "confirmed" | "failed" | "processed" | "missing";
interface ResponsePlan {
  status?: readonly [Status, Status];
  heights?: readonly [number, number];
  wrong?: "start" | "end";
  onRead?: (method: string, count: number) => void;
}

async function simulated(
  receipt: PersistedPendingRecord, run: () => Promise<string>, plan: ResponsePlan = {},
) {
  const saved = globalThis.fetch;
  const calls: string[] = [];
  const wrong: string[] = [];
  globalThis.fetch = async (url, options) => {
    const endpoint = String(url).includes("one.example") ? 0 : 1;
    const input = JSON.parse(String(options?.body));
    const reply = ({ id, method, params }: { id: number | string; method: string; params: unknown[] }) => {
      calls.push(method);
      const count = calls.filter(m => m === method).length;
      plan.onRead?.(method, count);
      let result: unknown;
      if (method === "getGenesisHash") {
        const when = count <= 2 ? "start" : "end";
        result = plan.wrong === when && endpoint === 1 ? GENESIS_HASH.devnet : GENESIS_HASH[scope.network];
      } else if (method === "getSignatureStatuses") {
        if (JSON.stringify(params) !== JSON.stringify([[receipt.signature], { searchTransactionHistory: true }])) wrong.push("parameters");
        const state = plan.status?.[endpoint] ?? "confirmed";
        result = { context: { slot: 560 }, value: [state === "missing" ? null : {
          slot: 540, confirmationStatus: state === "failed" ? "confirmed" : state, err: state === "failed" ? "AccountInUse" : null,
        }] };
      } else if (method === "getEpochInfo") {
        result = { absoluteSlot: 560, epoch: 0, slotIndex: 560, slotsInEpoch: 1024, blockHeight: plan.heights?.[endpoint] ?? 450 };
      } else wrong.push(method);
      return { jsonrpc: "2.0", id, result };
    };
    return Response.json(Array.isArray(input) ? input.map(reply) : reply(input));
  };
  try {
    const state = await run();
    assert.deepEqual(wrong, []);
    return { calls, state };
  } finally { globalThis.fetch = saved; }
}

const session = () => ({ settings, signal: new AbortController().signal, current: () => true });

for (const [name, item, status] of [
  ["confirmed", combined, "confirmed"], ["failed", vote, "failed"], ["expired", execution, "missing"],
] as const) {
  test("paired " + name + " retires only the checked record with explicit settlement", async () => {
    const { put, store, data } = local();
    const second: PersistedPendingRecord = { ...vote, index: "55", signature: sig("7"), action: "reject" };
    put(signed, second);
    const memory = { ...item };
    assert.equal(store.set(memory).status, "persisted");
    const { state, calls } = await simulated(item, () => checkSavedAction(scope, item, session(), store), { status: [status, status] });
    assert.equal(state, name);
    assert.equal(calls.filter(m => m === "getGenesisHash").length, 4);
    assert.equal(calls.filter(m => m === "getSignatureStatuses").length, name === "expired" ? 4 : 2);
    assert.deepEqual(JSON.parse(data.get(signed)!), [second]);
    assert.equal(data.has(executed(item.index)), false);
    assert.equal(store.matchesReceipt(memory), false);
    for (const key of [
      ...(item.action !== "execute" ? [pendingTombstoneStorageKey(multisig, signer)] : []),
      ...(item.action !== "approve" ? [pendingExecuteTombstoneStorageKey(multisig, item.index)] : []),
    ]) {
      const history = JSON.parse(data.get(key)!);
      assert.equal(history.length, 1);
      assert.equal(history[0].signature, item.signature);
      assert.equal(history[0].outcome, name);
    }
  });
}

test("disagreement, stale heights, unavailable cluster and final cluster changes never retire", async () => {
  for (const plan of [
    { status: ["confirmed", "failed"] }, { status: ["confirmed", "missing"] }, { status: ["processed", "processed"] },
    { status: ["missing", "missing"], heights: [450, 300] }, { wrong: "start" }, { wrong: "end" },
  ] as const) {
    const { data, put, writes, store } = local();
    put(signed, vote);
    const before = data.get(signed);
    const { state, calls } = await simulated(vote, () => checkSavedAction(scope, vote, session(), store), plan);
    assert.equal(state, "wrong" in plan ? "network" : "pending");
    if ("wrong" in plan && plan.wrong === "start") assert.deepEqual(calls, ["getGenesisHash", "getGenesisHash"]);
    assert.equal(data.get(signed), before);
    assert.equal(writes.length, 0);
  }
});

test("no request on missing, unscoped, malformed or retired actions, or an active sheet", async () => {
  const { put, store, data } = local();
  const run = (item = vote) => simulated(item, () => checkSavedAction(scope, item, session(), store));
  assert.deepEqual(await run(), { state: "changed", calls: [] });
  for (const patch of [{ network: undefined }, { network: "devnet" as const }, { signer: other }, { multisig: other }]) {
    const old = { ...vote, ...patch };
    put(signed, old);
    assert.deepEqual(await run(old), { state: "changed", calls: [] });
  }
  data.set(signed, "{");
  assert.deepEqual(await run(), { state: "changed", calls: [] });
  put(signed, vote);
  const memory: PendingEntry = { ...vote };
  assert.equal(store.set(memory).status, "persisted");
  memory.active = new Promise(() => {});
  assert.deepEqual(await run(), { state: "busy", calls: [] });
});

test("removal, replacement, abort or account change during any check preserves the latest bytes", async () => {
  for (const step of ["disconnected", "removed", "changed", "aborted", "final"] as const) {
    const { put, data, store, writes } = local();
    const abort = new AbortController();
    let current = true;
    put(signed, vote);
    const changed = { ...vote, lastValidBlockHeight: 415 };
    const { state, calls } = await simulated(vote, () => checkSavedAction(scope, vote, {
      settings, signal: abort.signal, current: () => current,
    }, store), {
      onRead: (method, count) => {
        if (step === "final" && method === "getGenesisHash" && count === 4) put(signed, changed);
        if (step === "disconnected" && method === "getGenesisHash") current = false;
        if (method !== "getSignatureStatuses") return;
        if (step === "removed") data.delete(signed);
        if (step === "changed") put(signed, changed);
        if (step === "aborted") abort.abort();
      },
    });
    assert.equal(state, "changed");
    if (step === "disconnected") assert.equal(calls.length, 2);
    assert.equal(writes.length, 0);
    assert.equal(data.get(signed), step === "removed" ? undefined : JSON.stringify([["changed", "final"].includes(step) ? changed : vote]));
  }
});

test("a competing tab can replace the height during lock acquisition without losing the record", async () => {
  const changed = { ...vote, lastValidBlockHeight: 600 };
  const { put, data, store, writes } = local({
    query: async () => ({ held: [] }),
    async request(name, _options, callback) {
      put(signed, changed);
      return callback({ name });
    },
  });
  put(signed, vote);
  const { state } = await simulated(vote, () => checkSavedAction(scope, vote, session(), store));
  assert.equal(state, "changed");
  assert.equal(writes.length, 0);
  assert.equal(data.get(signed), JSON.stringify([changed]));
});

test("a late same-signature change cannot be retired by an old decision", () => {
  const { store, put, data, writes } = local();
  const changed = { ...vote, createdAt: vote.createdAt + 1 };
  put(signed, changed);
  assert.equal(store.retireRecovered(vote, "expired"), false);
  assert.equal(writes.length, 0);
  assert.equal(data.get(signed), JSON.stringify([changed]));
});

test("an existing vote keeps its prior lookup, match and settlement semantics", () => {
  const { store, data } = local();
  const memory = { ...vote };
  assert.equal(store.set(memory).status, "persisted");
  assert.equal(store.matchesReceipt(memory), true);
  assert.equal(store.matchesReceipt({ ...memory }), false);
  assert.equal(store.find(multisig, vote.index, vote.action, signer), memory);
  store.clear(memory, "failed");
  assert.equal(store.matchesReceipt(memory), false);
  assert.equal(data.has(signed), false);
  assert.equal(JSON.parse(data.get(pendingTombstoneStorageKey(multisig, signer))!)[0].outcome, "failed");
});
