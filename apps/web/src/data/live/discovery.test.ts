import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { decodeMultisig, SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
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
  const store = new Map<string, { owner: string; data: Buffer }>([[MULTISIG, { owner: SQUADS_PROGRAM_ID, data: DATA }]]);
  const wire = (a: { owner: string; data: Buffer }) => ({ data: [a.data.toString("base64"), "base64"], executable: false, lamports: 1_000_000, owner: a.owner, rentEpoch: 0, space: a.data.length });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const host = new URL(String(input)).host;
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ host, method: req.method });
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
    const ctx = { slot: 100 };
    if (req.method === "getProgramAccounts") {
      if (host === new URL(PUBLIC).host) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Indexed requests require a personal token." } }), { status: 403 });
      }
      const [program, cfg] = req.params as [string, { filters: ({ memcmp: { offset: number; bytes: string } } | { dataSize: number })[] }];
      const rows = [...store].filter(([, a]) => a.owner === program && cfg.filters.every((f) => ("dataSize" in f
        ? a.data.length === f.dataSize
        : a.data.subarray(f.memcmp.offset, f.memcmp.offset + b58(f.memcmp.bytes).length).equals(b58(f.memcmp.bytes)))));
      return ok({ context: ctx, value: rows.map(([pubkey, a]) => ({ pubkey, account: wire(a) })) });
    }
    if (req.method === "getMultipleAccounts") {
      const [keys] = req.params as [string[]];
      return ok({ context: ctx, value: keys.map((k) => (store.has(k) ? wire(store.get(k)!) : null)) });
    }
    if (req.method === "getAccountInfo") {
      const [key] = req.params as [string];
      return ok({ context: ctx, value: store.has(key) ? wire(store.get(key)!) : null });
    }
    if (req.method === "getTokenAccountsByOwner") return ok({ context: ctx, value: [] });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `unexpected ${req.method}` } }), { status: 200 });
  };
  return { fetch, calls };
}

function provider(identity: { member?: Address | null; watching?: Address | null }, fetch: typeof globalThis.fetch) {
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
