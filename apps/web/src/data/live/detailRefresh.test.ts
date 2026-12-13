import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts } from "@sqds/multisig";
import { shareReads } from "@opensquadron/solana";
import { decodeMultisig, decodeSquadsAccount, proposalPda } from "@opensquadron/squads";
import { readActivityGroup, readActivityRange } from "../api/range.ts";
import { createLiveProvider } from "./provider.ts";
import { context, LIVE_INDEX as index, LIVE_MULTISIG as multisig, testSource } from "./testsupport/source.ts";

for (const mode of ["proposal", "range", "group"] as const) test(`explicit ${mode} refresh sees changes immediately, even with display sharing enabled`, async t => {
  const source = testSource();
  const origin = "https://app.example";
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { origin }, configurable: true });
  t.after(() => {
    shareReads(false);
    if (old) Object.defineProperty(globalThis, "location", old);
    else Reflect.deleteProperty(globalThis, "location");
  });
  const primary = origin + "/v1/rpc";
  const secondary = "https://rpc-b.test";
  const evidence: string[] = [];
  const marks: (string | null)[] = [];
  const address = mode === "group" ? multisig : proposalPda(multisig, index);
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { id, method, params: [keys] } = JSON.parse(String(init?.body));
    const endpoint = String(url).replace(/\/$/, "");
    assert.ok(endpoint === primary || endpoint === secondary);
    marks.push(new Headers(init?.headers).get("X-OpenSquadron-Projection"));
    if (mode === "group" && method === "getProgramAccounts") {
      return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 100 }, value: [] } });
    }
    assert.equal(method, "getMultipleAccounts");
    if (mode === "group") assert.deepEqual(keys, [multisig]);
    if (keys.includes(address)) {
      evidence.push(endpoint);
    }
    const value = keys.map((key: string) => {
      const row = source.store.get(key);
      return row ? { owner: row.owner, lamports: 1, data: [row.dataB64, "base64"],
        executable: false, rentEpoch: 0, space: Buffer.from(row.dataB64, "base64").length } : null;
    });
    return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 100 }, value } });
  };
  const provider = createLiveProvider({ ...source.options, rpc: undefined, serverUrl: origin, rpcEndpoints: [primary, secondary], fetch });
  shareReads();
  if (mode === "group") {
    const before = await readActivityGroup(provider, multisig, context().signal);
    const header = source.store.get(address)!;
    const threshold = before.threshold === 1 ? 2 : 1;
    header.dataB64 = accounts.Multisig.fromArgs({ ...decodeMultisig(header), threshold }).serialize()[0].toString("base64");
    const after = await readActivityGroup(provider, multisig, context().signal);
    assert.equal(after.transactionIndex, before.transactionIndex);
    assert.equal(after.threshold, threshold);
    assert.deepEqual(evidence, [primary, secondary, primary, secondary]);
    assert.ok(marks.every(mark => mark === null));
    return;
  }
  const read = () => mode === "proposal" ? provider.read("useProposal", { multisig, index }, context())
    : readActivityRange(provider, { multisig, from: index, to: index, highest: index }, context().signal).then(rows => rows[0]!);
  assert.equal((await read()).status, "approved");
  const info = source.store.get(address)!;
  const current = decodeSquadsAccount(info, "Proposal");
  const cancelled = accounts.Proposal.fromArgs({ ...current, status: { __kind: "Cancelled", timestamp: 1796385590 } });
  info.dataB64 = cancelled.serialize()[0].toString("base64");
  assert.equal((await read()).status, "cancelled");
  // Ranges read each header first, then re-check it with its transaction.
  assert.deepEqual(evidence, Array.from({ length: mode === "proposal" ? 2 : 4 }, () => [primary, secondary]).flat());
  assert.ok(marks.every(mark => mark === null));
});

test("isolated group observations cannot substitute for other data or mix with a range", async () => {
  const { provider, verifiedCalls } = testSource();
  const group = { ...context(), activityGroup: true as const };
  await assert.rejects(provider.read("useProposals", { multisig }, group), /on its own/);
  await assert.rejects(provider.read("useSquadron", { multisig }, { ...group, decisionsOnly: true }), /on its own/);
  await assert.rejects(provider.read("useProposals", { multisig }, { ...group, archiveRange: {
    from: index, to: index, highest: index, report: () => assert.fail(),
  } }), /on its own/);
  assert.equal(verifiedCalls.length, 0);
});
