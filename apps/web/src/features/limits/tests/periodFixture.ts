/** Independent little-endian Solana account fixtures. No generated account codecs. */
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import type { SquadronSnapshot, SpendingLimitPeriod } from "@opensquadron/contracts";
import type { Settings } from "../../../app/settings.ts";

export const providers: Settings = {
  version: 1, network: "mainnet-beta", rpcPrimary: "https://alpha.test",
  rpcSecondary: "https://bravo.test", serverUrl: "", explorer: "solscan",
};
const program = new PublicKey("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
const owner = "Sysvar1111111111111111111111111111111111111";
const clock = "SysvarC1ock11111111111111111111111111111111";
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed));
const bytes = Buffer.from("multisig");
const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync([bytes, ...seeds], program);
const [group, bump] = pda(bytes, key(60).toBytes());
const [vault] = pda(group.toBytes(), Buffer.from("vault"), Buffer.of(0));
const parties = [key(61), key(62)];
const periods: SpendingLimitPeriod[] = ["oneTime", "day", "week", "month"];
const seed = (i: number) => key(i + 64);
const grant = (i: number) => pda(group.toBytes(), Buffer.from("spending_limit"), seed(i).toBytes());

function le(value: bigint | number, width = 8) {
  const data = Buffer.alloc(width);
  for (let i = 0; i < width; i++) data[i] = Number(BigInt(value) >> BigInt(i * 8) & 255n);
  return data;
}
const blob = (data: Buffer, programOwner = program.toBase58()) => ({
  owner: programOwner, lamports: 1_000_000, executable: false,
  data: [data.toString("base64"), "base64"], rentEpoch: 0, space: data.length,
});
const keys = (addresses: string[]) => [le(addresses.length, 4), ...addresses.map(k => new PublicKey(k).toBytes())];

export type Failure = "none" | "missing" | "diverge" | "updated" | "mutated" | "role" | "pda" |
  "owner" | "otherNetwork" | "noClock" | "badSlot" | "oldSlot" | "stale" | "straddle" | "hold" | "failure";

export function createPeriodFixture(at = Math.floor(Date.now() / 1000)) {
  const snapshot: SquadronSnapshot = {
    multisig: group.toBase58(), createKey: key(60).toBase58(), configAuthority: null, threshold: 1,
    timeLockSec: 0, transactionIndex: "0", staleTransactionIndex: "0", rentCollector: null, slot: 100,
    members: parties.map(member => ({ key: member.toBase58(), initiate: true, vote: true, execute: true, kind: "human" })),
    vaults: [{ index: 0, address: vault.toBase58() }],
    spendingLimits: [
      { address: grant(0)[0].toBase58(), vaultIndex: 0, mint: "SOL", amount: "1500000000", remaining: "0",
        period: "day", members: parties.map(member => member.toBase58()), destinations: [key(63).toBase58()] },
      { address: grant(1)[0].toBase58(), vaultIndex: 0, mint: key(66).toBase58(), amount: "18446744073709551615",
        remaining: "0", period: "oneTime", members: [key(61).toBase58()], destinations: [] },
    ],
  };
  const chain = {
    snapshot, mode: "none" as Failure, at, lastReset: BigInt(at - 86401), skew: 0,
    calls: [] as { leg: number; method: string; addresses?: string[]; floor?: number }[],
    aborted: 0, resume: () => {},
  };
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const leg = [providers.rpcPrimary, providers.rpcSecondary].indexOf(url.origin);
    if (leg < 0 || init?.credentials !== "omit" || init.redirect !== "error" || init.cache !== "no-store" ||
      init.referrerPolicy !== "no-referrer" || init.method !== "POST") throw Error("Unexpected request");
    const { id, method, params } = JSON.parse(String(init.body));
    const reply = (result: unknown) => new Response(JSON.stringify({ id, jsonrpc: "2.0", result }));
    const mode = chain.mode;
    if (method === "getGenesisHash") {
      chain.calls.push({ leg, method });
      return reply(mode === "otherNetwork" && leg === 1 ? "other" : genesis);
    }
    if (method !== "getMultipleAccounts") throw Error("Unexpected method");
    const addresses: string[] = params[0];
    const timed = addresses.includes(clock);
    chain.calls.push({ leg, method, addresses, floor: params[1].minContextSlot });
    if (mode === "failure" && leg) throw Error("private endpoint https://bravo.test/?key=SECRET");
    if (mode === "hold" && leg && timed) await new Promise<void>(resolve => {
      chain.resume = resolve;
      init.signal?.addEventListener("abort", () => { chain.aborted++; resolve(); }, { once: true });
    });
    const slot = timed ? (mode === "oldSlot" ? 101 : 111 + leg) : 110;
    const value = addresses.map(address => {
      if (address === clock) {
        if (mode === "noClock" && leg) return null;
        const unix = chain.at + (leg ? chain.skew : 0) - (mode === "stale" ? 120 : mode === "straddle" ? leg : 0);
        return blob(Buffer.concat([le(slot + (mode === "badSlot" ? 1 : 0)), Buffer.alloc(24), le(unix)]), owner);
      }
      if (address === snapshot.multisig) return blob(Buffer.concat([
        Buffer.from([224, 116, 121, 186, 68, 161, 79, 236]), key(60).toBytes(), Buffer.alloc(32),
        le(1, 2), le(0, 4), le(0), le(0), Buffer.of(0, bump), le(2, 4),
        ...parties.flatMap(k => [k.toBytes(), Buffer.of(mode === "role" ? 6 : 7)]),
      ]));
      const i = snapshot.spendingLimits.findIndex(row => row.address === address);
      const item = snapshot.spendingLimits[i];
      if (!item || mode === "missing") return null;
      const changed = mode === "updated" || (mode === "diverge" && leg) || (mode === "mutated" && timed);
      return blob(Buffer.concat([
        Buffer.from([10, 201, 27, 160, 218, 195, 222, 152]), group.toBytes(), seed(mode === "pda" ? 3 : i).toBytes(),
        Buffer.of(item.vaultIndex), item.mint === "SOL" ? Buffer.alloc(32) : new PublicKey(item.mint).toBytes(),
        le(BigInt(item.amount)), Buffer.of(periods.indexOf(item.period)), le(changed ? 1 : BigInt(item.remaining)),
        le(chain.lastReset), Buffer.of(grant(i)[1]), ...keys(item.members), ...keys(item.destinations),
      ]), mode === "owner" ? owner : program.toBase58());
    });
    return reply({ context: { slot }, value });
  };
  return { chain, request };
}
