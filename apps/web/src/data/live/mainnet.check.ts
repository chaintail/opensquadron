/** Explicit opt-in public, read-only instrument. Never imported by the app or offline tests. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createVenueRegistry } from "@opensquadron/venues";
import { ProposalViewSchema, SquadronSnapshotSchema, ValuedBalanceSchema } from "@opensquadron/contracts";
import { createLiveProvider } from "./provider.ts";

const directory = fileURLToPath(new URL("./proof/", import.meta.url));
mkdirSync(directory, { recursive: true });
const started = performance.now();
const multisig = process.env.WEB_LIVE_MULTISIG ?? "CpPbqFpDG6TrhNseVpcA4xCTWiKMFgj2D8uyir411pim";
const endpoints: [string, string] = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
const permitted = new Set(["getMultipleAccounts", "getProgramAccounts", "getTokenAccountsByOwner"]);
let calls = 0;
const requests: { host: string; methods: string[]; status: number }[] = [];
const queues = new Map<string, Promise<void>>();
/** Keep this proof within the shared public endpoints' request budgets. */
async function publicFetch(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const host = new URL(String(input)).hostname;
  const previous = queues.get(host) ?? Promise.resolve();
  let release!: () => void;
  queues.set(host, new Promise<void>(resolve => { release = resolve; }));
  await previous;
  try { return await fetch(input, init); }
  finally { await new Promise(resolve => setTimeout(resolve, 350)); release(); }
}
const provider = createLiveProvider({ rpcEndpoints: endpoints, squadrons: [multisig],
  venues: createVenueRegistry({ venues: [], readGateFile: async () => null }),
  fetch: async (input, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { method: string } | { method: string }[];
      for (const request of Array.isArray(body) ? body : [body]) {
        assert.ok(permitted.has(request.method), `Read-only instrument refused ${request.method}`); calls++;
      }
    }
    const response = await publicFetch(input, init);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { method: string } | { method: string }[];
      requests.push({ host: new URL(String(input)).hostname, methods: (Array.isArray(body) ? body : [body]).map(r => r.method), status: response.status });
    }
    return response;
  },
});
const context = { signal: AbortSignal.timeout(90_000) };
let status = "FAIL";
let passed = 0;
try {
  const snapshot = SquadronSnapshotSchema.parse(await provider.read("useSquadron", { multisig }, context)); passed++;
  const proposals = ProposalViewSchema.array().parse(await provider.read("useProposals", { multisig }, context));
  assert.ok(proposals.length > 0, "Public squadron has no readable proposals");
  assert.ok(proposals.every(p => p.read.match && p.multisig === multisig)); passed++;
  const balances = ValuedBalanceSchema.array().parse(await provider.read("useBalances", { multisig }, context));
  assert.ok(balances.length > 0); passed++;
  const evidence = { instrument: "WEB-02b live hook provider / two public mainnet RPCs", observedAt: new Date().toISOString(),
    endpoints, multisig, calls, requests, snapshot, proposals, balances };
  const payload = JSON.stringify(evidence, null, 2) + "\n";
  const path = `${directory}mainnet.json`;
  writeFileSync(path, payload);
  const sha = createHash("sha256").update(payload).digest("hex");
  writeFileSync(`${path}.sha256`, `${sha}  mainnet.json\n`);
  status = "PASS";
  console.log(`PASS mainnet counts=${passed}/3 proposals=${proposals.length} balances=${balances.length} sha=${sha} duration=${((performance.now()-started)/1000).toFixed(2)}s receipt=${path}`);
} catch (error) {
  const payload = JSON.stringify({ instrument: "WEB-02b live hook provider", status, passed, total: 3, calls, requests, error: String(error) }, null, 2) + "\n";
  const path = `${directory}mainnet-failure.json`;
  writeFileSync(path, payload);
  console.log(`FAIL mainnet counts=${passed}/3 sha=${createHash("sha256").update(payload).digest("hex")} duration=${((performance.now()-started)/1000).toFixed(2)}s receipt=${path}`);
  process.exitCode = 1;
}
