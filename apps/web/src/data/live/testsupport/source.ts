/** Test-only RPC transport over independent SDK account vectors. Never imported by index.ts. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, PerpsVenue, ProgramAccountFilter } from "@opensquadron/contracts";
import { vaultPda } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { createFixtureData, FIXTURE_USDC } from "../../fixture/data.ts";
import { createLiveProvider } from "../provider.ts";
import type { LiveProviderOptions } from "../provider.ts";
import type { LiveRpc } from "../balances.ts";

const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/accounts.json")), "utf8")) as {
  cases: { name: string; input: { address: string; owner: string; dataHex: string } }[];
};
function account(name: string): AccountInfo {
  const v = vectors.cases.find(v => v.name === name)!.input;
  return { address: v.address, owner: v.owner, lamports: "1", executable: false,
    dataB64: Buffer.from(v.dataHex, "hex").toString("base64"), slot: 100 };
}
export const LIVE_MULTISIG = account("multisig_rent_none").address;
export const LIVE_INDEX = "9007199254740993";
export const LIVE_VAULT = vaultPda(LIVE_MULTISIG, 0);
export const TOKEN_ACCOUNT = new PublicKey(Uint8Array.from({ length: 32 }, () => 13)).toBase58();
export const context = () => ({ signal: new AbortController().signal });
export function testSource(overrides: Partial<LiveProviderOptions> = {}) {
  const data = createFixtureData();
  const mint = Buffer.alloc(82); mint[44] = 6; mint[45] = 1;
  const token = Buffer.alloc(165);
  new PublicKey(FIXTURE_USDC).toBuffer().copy(token, 0);
  new PublicKey(LIVE_VAULT).toBuffer().copy(token, 32);
  token.writeBigUInt64LE(9007199254740993n, 64); token[108] = 1;
  const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const store = new Map([
    account("multisig_rent_none"), account("proposal_approved"), account("vault_transaction_transfer_no_lookup"),
    { address: LIVE_VAULT, owner: "11111111111111111111111111111111", lamports: "1000000001", executable: false, dataB64: "", slot: 100 },
    { address: FIXTURE_USDC, owner: tokenProgram, lamports: "1", executable: false, dataB64: mint.toString("base64"), slot: 100 },
    { address: TOKEN_ACCOUNT, owner: tokenProgram, lamports: "1", executable: false, dataB64: token.toString("base64"), slot: 100 },
  ].map(a => [a.address, a]));
  let mismatch = false, wrongHash = false, denyQueries = false;
  const verifiedCalls: string[][] = [];
  const forbidden = async (): Promise<never> => { throw new Error("Unexpected write or simulation"); };
  const rpc: LiveRpc = {
    endpoint: "https://rpc-a.test",
    getAccount: forbidden, getAccounts: forbidden,
    async readVerified(addresses) {
      verifiedCalls.push(addresses);
      const accounts = addresses.map(a => structuredClone(store.get(a) ?? null));
      return { accounts, read: { match: !mismatch, endpoints: ["https://rpc-a.test", "https://rpc-b.test"],
        accounts: accounts.map((info, i) => ({ address: addresses[i]!, slot: 100,
          dataHash: wrongHash ? "0".repeat(64) : createHash("sha256").update(Buffer.from([info ? 1 : 0])).update(Buffer.from(info?.dataB64 ?? "", "base64")).digest("hex") })) } };
    },
    async getProgramAccounts(program, filters) {
      if (denyQueries) throw new Error("Query unavailable");
      return [...store.values()].filter(a => a.owner === program && filters.every((f: ProgramAccountFilter) => {
        const bytes = Buffer.from(a.dataB64, "base64");
        if ("dataSize" in f) return bytes.length === f.dataSize;
        let n = 0n;
        for (const c of f.memcmp.bytesB58) n = n * 58n + BigInt("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(c));
        const hex = n.toString(16);
        const match = Buffer.concat([Buffer.alloc(f.memcmp.bytesB58.match(/^1*/)?.[0].length ?? 0),
          n === 0n ? Buffer.alloc(0) : Buffer.from(hex.padStart(Math.ceil(hex.length / 2) * 2, "0"), "hex")]);
        return bytes.subarray(f.memcmp.offset, f.memcmp.offset + match.length).equals(match);
      }));
    },
    async getTokenBalances(owner) { return owner === LIVE_VAULT ? [{ account: TOKEN_ACCOUNT, mint: FIXTURE_USDC, owner, tokenProgram,
      amount: { value: "1", source: "chain", observedAt: 1, stale: false } }] : []; },
    getLatestBlockhash: forbidden, simulate: forbidden, send: forbidden, getSignatureStatuses: forbidden,
  };
  const venue: PerpsVenue = {
    id: "jupiter", capabilities: { maturity: "production", settle: "keeper", symbols: ["SOL"], needsOnboarding: false, carryModel: "borrow" },
    async status() { return data.venueStatus.jupiter; }, async markets() { return data.markets.filter(m => m.venue === "jupiter"); },
    async positions() { return []; }, quote: forbidden, buildOpen: forbidden, buildClose: forbidden,
    buildOuterPrelude: forbidden, async settlement() { return { state: "pending", request: TOKEN_ACCOUNT, expiresAt: 1796385645000 }; },
    decode: () => null, explainError: () => null,
  };
  const options: LiveProviderOptions = {
    proposalIndexPeer: { endpoint: "https://rpc-b.test", getProgramAccounts: rpc.getProgramAccounts.bind(rpc) },
    rpc, squadrons: [LIVE_MULTISIG], venues: createVenueRegistry({ venues: [venue], readGateFile: async () => null }),
    now: () => 1796385600000,
    market: { id: "keyless", async prices(mints) { return Object.fromEntries(mints.flatMap(m => data.prices[m] ? [[m, data.prices[m]!]] : [])); },
      async history(mint, range) { return data.history[mint]![range]; },
      async pools(mint) { return data.pools[mint] ?? []; }, async global() { return data.globalMarket; } },
    async intel() { return data.health; },
    fetch: async () => { throw new Error("Unexpected network request"); }, ...overrides,
  };
  return { provider: createLiveProvider(options), options, rpc, store, venue, verifiedCalls,
    mismatch: () => { mismatch = true; }, wrongHash: () => { wrongHash = true; }, denyQueries: () => { denyQueries = true; } };
}

export function lookupFixture(lastExtendedSlot = 99) {
  const vectors = JSON.parse(readFileSync(new URL(import.meta.resolve("@opensquadron/vectors/out/squads/message.json")), "utf8")) as {
    cases: { name: string; input: { lookupTables: { key: string; addresses: string[] }[] } }[];
  };
  const { key, addresses } = vectors.cases.find(row => row.name === "one_lookup_program_loaded")!.input.lookupTables[0]!;
  const template = account("vault_transaction_one_lookup_program_loaded");
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1);
  header.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 4);
  header.writeBigUInt64LE(BigInt(lastExtendedSlot), 12);
  const bytes = Buffer.concat([header, ...addresses.map(a => new PublicKey(a).toBuffer())]);
  const table = { ...template, address: key, owner: "AddressLookupTab1e1111111111111111111111111", dataB64: bytes.toString("base64") };
  return { key, template, table };
}
