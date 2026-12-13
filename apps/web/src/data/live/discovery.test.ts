import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { decodeMultisig, DiscoveryError, memberOffset, SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { readRoster } from "../api/windows.ts";
import { createConfiguredLiveProvider } from "./startup.ts";

const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as {
  cases: { name: string; input: { address: string; owner: string; dataHex: string } }[];
};
const vector = vectors.cases.find((v) => v.name === "multisig_rent_none")!.input;
const MULTISIG = vector.address;
const DATA = Buffer.from(vector.dataHex, "hex");
const MEMBERS = decodeMultisig({ address: MULTISIG, owner: vector.owner, lamports: "1", executable: false, dataB64: DATA.toString("base64"), slot: 100 })
  .members.map((m) => m.key.toBase58());
const STRANGER = new PublicKey(Uint8Array.from({ length: 32 }, () => 201)).toBase58();
const LISTING = "https://rpc-a.test";
const PUBLIC = "https://solana-rpc.publicnode.com";

function b58(text: string): Buffer {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(c));
  const hex = n.toString(16);
  return Buffer.concat([Buffer.alloc(text.match(/^1*/)?.[0].length ?? 0), n === 0n ? Buffer.alloc(0) : Buffer.from(hex.padStart(Math.ceil(hex.length / 2) * 2, "0"), "hex")]);
}

/** Two JSON-RPC hosts serving one Squads multisig; the public one refuses indexed queries, as on mainnet. */
function chain() {
  const calls: { host: string; method: string }[] = [];
  const probes: number[] = [];
  const fault = { self: false, denyProbe: 0, missingOnPeer: "", onProbe: () => {}, onPair: () => {} };
  const store = new Map<string, { owner: string; data: Buffer }>([[MULTISIG, { owner: SQUADS_PROGRAM_ID, data: DATA }]]);
  const wire = (a: { owner: string; data: Buffer }) => ({ data: [a.data.toString("base64"), "base64"], executable: false, lamports: 1_000_000, owner: a.owner, rentEpoch: 0, space: a.data.length });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const host = new URL(String(input)).host;
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ host, method: req.method });
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
    const ctx = { slot: 100 };
    const denied = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id,
      error: { code: -32602, message: "Sensitive endpoint detail" } }), { status: 403 });
    if (req.method === "getProgramAccounts") {
      if (host === new URL(PUBLIC).host) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Indexed requests require a personal token." } }), { status: 403 });
      }
      const [program, cfg] = req.params as [string, { filters: ({ memcmp: { offset: number; bytes: string } } | { dataSize: number })[] }];
      for (const f of cfg.filters) {
        if (!("memcmp" in f) || f.memcmp.offset < memberOffset("none", 0)) continue;
        probes.push(f.memcmp.offset);
        fault.onProbe();
        if (fault.denyProbe === probes.length) return denied();
      }
      const rows = [...store].filter(([, a]) => a.owner === program && cfg.filters.every((f) => ("dataSize" in f
        ? a.data.length === f.dataSize
        : a.data.subarray(f.memcmp.offset, f.memcmp.offset + b58(f.memcmp.bytes).length).equals(b58(f.memcmp.bytes)))));
      return ok({ context: ctx, value: rows.map(([pubkey, a]) => ({ pubkey, account: wire(a) })) });
    }
    if (req.method === "getMultipleAccounts") {
      fault.onPair();
      const [keys] = req.params as [string[]];
      return ok({ context: ctx, value: keys.map(k => k === fault.missingOnPeer && host === new URL(PUBLIC).host
        ? null : store.has(k) ? wire(store.get(k)!) : null) });
    }
    if (req.method === "getAccountInfo") {
      if (fault.self) return denied();
      const [key] = req.params as [string];
      return ok({ context: ctx, value: store.has(key) ? wire(store.get(key)!) : null });
    }
    if (req.method === "getTokenAccountsByOwner") return ok({ context: ctx, value: [] });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `unexpected ${req.method}` } }), { status: 200 });
  };
  return { fetch, calls, probes, store, fault };
}

function provider(identity: { member?: Address | null | (() => Address | null); watching?: Address | null }, fetch: typeof globalThis.fetch) {
  return createConfiguredLiveProvider({
    pair: { ok: true, pair: [LISTING, PUBLIC] },
    serverUrl: "",
    watching: identity.watching ?? null,
    member: identity.member ?? null,
    venues: createVenueRegistry({ venues: [], readGateFile: async () => null }),
    fetch,
  });
}
const context = () => ({ signal: new AbortController().signal });

/** Build a separate, valid public address with STRANGER at the selected rank. */
function group(net: ReturnType<typeof chain>, layout: "none" | "some", rank: number) {
  const raw = vectors.cases.find(v => v.name === "multisig_rent_" + layout)!.input;
  const create = Buffer.alloc(32, 100 + rank);
  const seed = Buffer.from("multisig");
  const [pda, bump] = PublicKey.findProgramAddressSync([seed, seed, create], new PublicKey(SQUADS_PROGRAM_ID));
  const data = Buffer.alloc(memberOffset(layout, rank + 1));
  Buffer.from(raw.dataHex, "hex").copy(data, 0, 0, memberOffset(layout, 0));
  create.copy(data, 8);
  data.writeUInt16LE(1, 72);
  data.fill(0, 78, 94);
  data[memberOffset(layout, 0) - 5] = bump;
  data.writeUInt32LE(rank + 1, memberOffset(layout, 0) - 4);
  for (let i = 0; i <= rank; i++) {
    const offset = memberOffset(layout, i);
    data.fill(i === rank ? 201 : i + 1, offset, offset + 32);
    data[offset + 32] = 7;
  }
  net.store.set(pda.toBase58(), { owner: SQUADS_PROGRAM_ID, data });
  return pda.toBase58();
}

test("a denied wallet query without any coverage fails the whole lookup and preserves the typed cause", async () => {
  const { fetch, probes, fault } = chain();
  const p = provider({ member: STRANGER }, fetch);
  fault.denyProbe = 1;
  await assert.rejects(readRoster(p, context().signal), error => error instanceof DiscoveryError &&
    error.cause instanceof Error && !JSON.stringify(error).includes("Sensitive endpoint detail"));
  const next = await readRoster(p, context().signal);
  assert.equal(next.search?.window?.next, 20);
  assert.equal(probes.length, 21);
});

test("the first failed layout can be retried after partial member results without hiding the earlier row", async () => {
  const { fetch, probes, fault } = chain();
  const p = provider({ member: MEMBERS[0]! }, fetch);
  fault.denyProbe = 4;
  const first = await readRoster(p, context().signal);
  assert.deepEqual(first.rows.map(s => s.multisig), [MULTISIG]);
  assert.equal(first.search?.window?.next, 3);
  assert.ok(first.search?.memberError instanceof DiscoveryError);
  assert.ok(first.search.memberError.cause instanceof Error);
  const next = await readRoster(p, context().signal, { previous: first, advance: true });
  assert.equal(next.search?.memberError, undefined);
  assert.equal(next.search?.window?.next, 20);
  assert.deepEqual(next.rows, first.rows);
  assert.deepEqual(probes.slice(3, 5), [memberOffset("some", 1), memberOffset("some", 1)]);
  assert.equal(probes.length, 21);
  // This successful continuation is not a cached complete initial read.
  fault.denyProbe = 25;
  await assert.rejects(p.read("useSquadrons", {}, context()), DiscoveryError);
  assert.equal(probes.length, 25);
});

test("explicit pages verify both layouts and preserve earlier rows and cursor through failure, retry and removal", async () => {
  const net = chain();
  const first = group(net, "none", 2);
  const middle = group(net, "some", 10);
  const last = group(net, "none", 19);
  const p = provider({ member: STRANGER }, net.fetch);
  const initial = await readRoster(p, context().signal);
  assert.deepEqual(initial.rows.map(s => s.multisig), [first]);
  assert.equal(net.probes.length, 20);
  assert.equal(net.calls.filter(c => c.method === "getMultipleAccounts").length, 2);
  net.fault.denyProbe = 24;
  const progress: number[] = [];
  const partial = await readRoster(p, context().signal, { previous: initial, advance: true,
    progress: window => progress.push(window.next) });
  assert.deepEqual(progress, [21, 22, 23]);
  assert.ok(partial.search?.memberError instanceof DiscoveryError);
  assert.deepEqual(partial.rows.map(s => s.multisig), [first, middle]);
  assert.ok(partial.expanded);
  const fixed = await readRoster(p, context().signal, { previous: partial, advance: true });
  assert.deepEqual(fixed.rows.map(s => s.multisig), [first, middle, last]);
  assert.equal(fixed.search?.window?.next, 40);
  assert.equal(net.probes.length, 41);
  assert.deepEqual(net.probes.slice(23, 25), [memberOffset("some", 11), memberOffset("some", 11)]);
  const where = memberOffset("some", 10);
  net.store.get(middle)!.data.fill(207, where, where + 32);
  const rechecked = await readRoster(p, context().signal, { previous: fixed });
  assert.deepEqual(rechecked.rows.map(s => s.multisig), [first, last]);
  assert.deepEqual(rechecked.search, fixed.search);
  assert.equal(net.probes.length, 41);
  const more = await readRoster(p, context().signal, { previous: rechecked, advance: true });
  assert.deepEqual(more.rows, rechecked.rows);
  assert.equal(net.probes.length, 61);
  assert.equal(more.search?.window?.next, 60);
});

test("a changed identity never publishes a delayed listing or a delayed paired read", async () => {
  for (const delay of ["onProbe", "onPair"] as const) {
    const net = chain();
    let member = MEMBERS[0]!;
    const p = provider({ member: () => member }, net.fetch);
    const expected = { mode: "wallet" as const, key: member };
    net.fault[delay] = () => { member = STRANGER; };
    await assert.rejects(readRoster(p, context().signal, { expected }), { name: "AbortError" });
    const count = net.calls.length;
    await assert.rejects(readRoster(p, context().signal, { expected }), { name: "AbortError" });
    assert.equal(net.calls.length, count);
  }
});

test("an unreadable match is separated from the confirmed roster, then checked again without repeating later offsets", async () => {
  const net = chain();
  const first = group(net, "some", 4);
  const other = group(net, "none", 10);
  const p = provider({ watching: STRANGER }, net.fetch);
  const initial = await readRoster(p, context().signal);
  net.fault.missingOnPeer = other;
  const failed = await readRoster(p, context().signal, { previous: initial, advance: true });
  assert.deepEqual(failed.rows.map(s => s.multisig), [first]);
  assert.deepEqual(failed.unavailable, [other]);
  net.fault.missingOnPeer = "";
  const healthy = await readRoster(p, context().signal, { previous: failed });
  assert.deepEqual(healthy.rows.map(s => s.multisig), [first, other]);
  assert.deepEqual(healthy.unavailable, []);
  assert.equal(net.probes.length, 40);
  net.fault.missingOnPeer = first;
  await assert.rejects(p.read("useSquadrons", {}, context()), /match/i);
});

test("aborting deeper discovery stops the offset loop at the last completed query", async () => {
  const net = chain();
  const p = provider({ member: STRANGER }, net.fetch);
  const first = await readRoster(p, context().signal);
  const controller = new AbortController();
  await assert.rejects(readRoster(p, controller.signal, { previous: first, advance: true,
    progress: w => { if (w.next === 22) controller.abort(); } }), { name: "AbortError" });
  assert.equal(net.probes.length, 22);
  assert.equal(first.search?.window?.next, 20);
});

test("a malformed watched account does not hide memberships or count as an absent address", async () => {
  const net = chain();
  const good = group(net, "some", 4);
  net.store.set(STRANGER, { owner: SQUADS_PROGRAM_ID, data: DATA });
  const p = provider({ watching: STRANGER }, net.fetch);
  const initial = await readRoster(p, context().signal);
  assert.ok(initial.search?.directError instanceof Error);
  assert.equal(initial.search.direct, undefined);
  assert.deepEqual(initial.rows.map(s => s.multisig), [good]);
  net.store.delete(STRANGER);
  const second = await readRoster(p, context().signal, { previous: initial, advance: true });
  assert.equal(second.search?.direct, "absent");
  assert.equal(second.search?.directError, undefined);
  assert.deepEqual(second.rows, initial.rows);
  assert.equal(net.probes.length, 20);
});

test("lookup control – a denied self request and an empty member index are not an empty watch list", async () => {
  const { fetch, probes, fault } = chain();
  fault.self = true;
  const p = provider({ watching: MULTISIG }, fetch);
  await assert.rejects(p.read("useSquadrons", {}, context()));
  const first = await readRoster(p, context().signal);
  assert.ok(first.search?.directError);
  assert.equal(first.search.direct, undefined);
  assert.equal(first.search.window?.next, 20);
  assert.deepEqual(first.rows, []);
  fault.self = false;
  const fixed = await readRoster(p, context().signal, { previous: first, advance: true });
  assert.equal(fixed.search?.directError, undefined);
  assert.equal(fixed.search?.direct, "matched");
  assert.deepEqual(fixed.rows.map(s => s.multisig), [MULTISIG]);
  assert.equal(probes.length, 20);
});

test("lookup control – a watched squadron survives a member index denial, but strict queries fail", async () => {
  const { fetch, calls, probes, fault } = chain();
  const p = provider({ watching: MULTISIG }, fetch);
  fault.denyProbe = 1;
  await assert.rejects(p.read("useSquadrons", {}, context()));
  fault.denyProbe = 2;
  const first = await readRoster(p, context().signal);
  assert.equal(first.search?.direct, "matched");
  assert.ok(first.search?.memberError);
  assert.deepEqual(first.rows.map(s => s.multisig), [MULTISIG]);
  const fixed = await readRoster(p, context().signal, { previous: first, advance: true });
  assert.equal(fixed.search?.memberError, undefined);
  assert.deepEqual(fixed.rows.map(s => s.multisig), [MULTISIG]);
  assert.equal(calls.filter(c => c.method === "getAccountInfo").length, 2);
  assert.equal(probes.length, 22);
});

test("lookup control – refreshing cached candidates verifies the current member even at the same transaction index", async () => {
  const { shareReads } = await import("@opensquadron/solana");
  const { fetch, probes, store, calls } = chain();
  const p = provider({ member: MEMBERS.at(-1)! }, fetch);
  shareReads();
  try {
    const first = await readRoster(p, context().signal);
    assert.deepEqual(first.rows.map(s => s.multisig), [MULTISIG]);
    const changed = Buffer.from(DATA);
    changed.fill(255, memberOffset("none", MEMBERS.length - 1), memberOffset("none", MEMBERS.length - 1) + 32);
    store.get(MULTISIG)!.data = changed;
    assert.equal(changed.readBigUInt64LE(78), DATA.readBigUInt64LE(78));
    const paired = () => calls.filter(c => c.method === "getMultipleAccounts").length;
    const prior = paired();
    const refreshed = await readRoster(p, context().signal, { previous: first });
    assert.deepEqual(refreshed.rows, []);
    assert.deepEqual(refreshed.unavailable, []);
    assert.equal(paired() - prior, 2);
    assert.equal(probes.length, 20);
  } finally {
    shareReads(false);
  }
});

test("a connected wallet lists every squadron it is a member of, found through the endpoint that answers indexed queries", async () => {
  assert.ok(MEMBERS.length > 0);
  for (const member of MEMBERS) {
    const { fetch, calls } = chain();
    const listed = await provider({ member }, fetch).read("useSquadrons", {}, context());
    assert.deepEqual(listed.map((s) => [s.multisig, s.memberCount]), [[MULTISIG, MEMBERS.length]], member);
    const queries = calls.filter((c) => c.method === "getProgramAccounts");
    // Discovery: at most 20 member-offset queries, all on the listing endpoint; the public one is never asked.
    assert.ok(queries.every((c) => c.host === "rpc-a.test"), JSON.stringify(queries));
    // The listed squadron itself is still read from both endpoints.
    assert.ok(calls.some((c) => c.host === "solana-rpc.publicnode.com" && c.method === "getMultipleAccounts"));
  }
});

test("a key that is no member finds nothing, and no key reads nothing", async () => {
  const stranger = chain();
  assert.deepEqual(await provider({ member: STRANGER }, stranger.fetch).read("useSquadrons", {}, context()), []);
  assert.ok(stranger.calls.filter((c) => c.method === "getProgramAccounts").length <= 20);
  const none = chain();
  assert.deepEqual(await provider({}, none.fetch).read("useSquadrons", {}, context()), []);
  assert.equal(none.calls.length, 0);
});

test("a watched member key finds its squadrons; a watched squadron address still lists that squadron", async () => {
  const byMember = chain();
  assert.deepEqual((await provider({ watching: MEMBERS[0]! }, byMember.fetch).read("useSquadrons", {}, context())).map((s) => s.multisig), [MULTISIG]);
  const bySquadron = chain();
  assert.deepEqual((await provider({ watching: MULTISIG }, bySquadron.fetch).read("useSquadrons", {}, context())).map((s) => s.multisig), [MULTISIG]);
});

test("one discovery per key while its result is fresh: a second list read does not query again", async () => {
  const { fetch, calls } = chain();
  const p = provider({ member: MEMBERS[0]! }, fetch);
  await p.read("useSquadrons", {}, context());
  const first = calls.filter((c) => c.method === "getProgramAccounts").length;
  await p.read("useSquadrons", {}, context());
  const second = calls.filter((c) => c.method === "getProgramAccounts").length - first;
  // The second read only re-reads the squadron's own spending limits and proposals, never the member offsets.
  assert.ok(second < first, `first=${first} second=${second}`);
});

test("only display queries can reuse account reads, even with the same pair and parameters", async () => {
  const { SolanaRpc, shareReads } = await import("@opensquadron/solana");
  const { fetch, calls } = chain();
  const reader = provider({ member: MEMBERS[0]! }, fetch);
  const endpoints = [LISTING, PUBLIC];
  const count = (host: string) => calls.filter(c => c.host === host && c.method === "getMultipleAccounts").length;
  shareReads();
  try {
    await Promise.all([reader.read("useSquadron", { multisig: MULTISIG }, context()),
      reader.read("useSquadron", { multisig: MULTISIG }, context())]);
    const counts = endpoints.map(url => count(new URL(url).host));
    assert.ok(counts.every(n => n >= 1), "both independent providers observed");
    await reader.read("useSquadron", { multisig: MULTISIG }, context());
    assert.deepEqual(endpoints.map(url => count(new URL(url).host)), counts);
    const signer = new SolanaRpc(endpoints, { batchSize: 1, fetch });
    await signer.readVerified([MULTISIG]);
    await signer.readVerified([MULTISIG]);
    assert.deepEqual(endpoints.map(url => count(new URL(url).host)), counts.map(n => n + 2));
  } finally {
    shareReads(false);
  }
});
