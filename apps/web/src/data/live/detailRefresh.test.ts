import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts } from "@sqds/multisig";
import { shareReads } from "@opensquadron/solana";
import { decodeSquadsAccount, proposalPda } from "@opensquadron/squads";
import { readActivityRange } from "../api/range.ts";
import { createLiveProvider } from "./provider.ts";
import { context, LIVE_INDEX as index, LIVE_MULTISIG as multisig, testSource } from "./testsupport/source.ts";

for (const mode of ["proposal", "range"] as const) test(`explicit ${mode} refresh sees the next vote immediately, even with display sharing enabled`, async t => {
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
  const address = proposalPda(multisig, index);
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { id, method, params: [keys] } = JSON.parse(String(init?.body));
    const endpoint = String(url).replace(/\/$/, "");
    assert.ok(endpoint === primary || endpoint === secondary);
    assert.equal(method, "getMultipleAccounts");
    if (keys.includes(address)) {
      evidence.push(endpoint);
      marks.push(new Headers(init?.headers).get("X-OpenSquadron-Projection"));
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
