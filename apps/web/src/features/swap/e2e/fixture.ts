/** Offline transport only. Replay the passed G-S1 swaps with the local Send bank's vault.
 * No key material or transaction submission. Both RPC labels read the same test bank.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { associatedTokenAddress, SolanaRpc, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createJupiterClient, JUPITER_AGGREGATOR_PROGRAM_ID, minimumOutRaw, SYSTEM_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { createBank } from "../../send/dev/bank.ts";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { USDC, SOL } from "../model.ts";
import directQuote from "../../../../../../tools/gates/s1/receipts/quote-direct.json" with { type: "json" };
import routedQuote from "../../../../../../tools/gates/s1/receipts/quote-routed.json" with { type: "json" };
import directIx from "../../../../../../tools/gates/s1/receipts/swap-ix-direct.json" with { type: "json" };
import routedIx from "../../../../../../tools/gates/s1/receipts/swap-ix-routed.json" with { type: "json" };
import gate from "../../../../../../proof/gates/s1.json" with { type: "json" };

export const ENDPOINTS = ["https://one.test", "https://two.example"];
export const CREATOR = TREASURER;
export const SLOT = directQuote.contextSlot;

export function fixture(routed = false) {
  const bank = createBank({
    createKey: RECIPIENT, threshold: 1, timeLock: 60, members: [{ key: CREATOR, mask: 7 }], rentCollector: null,
    vaultLamports: 7_000_000_000n, tokens: [{ mint: USDC_MINT, decimals: 6, raw: 12_230_000_000n }],
  });
  const { vault, multisig } = bank;
  const input = { multisig, vault, vaultIndex: 0, sellBalance: "12230000000", sell: USDC, buy: SOL, raw: "2000000", slippage: 50 };
  const source = associatedTokenAddress(vault, USDC_MINT);
  const destination = associatedTokenAddress(vault, WSOL_MINT);
  const original = routed ? routedQuote : directQuote;
  const route = structuredClone(routed ? routedIx : directIx);
  const replace = new Map([[gate.vault, vault], [gate.vaultUsdcAccount, source], [gate.vaultWsolAccount, destination]]);
  for (const ix of [...route.setupInstructions, route.swapInstruction, route.cleanupInstruction]) {
    for (const key of ix.accounts) key.pubkey = replace.get(key.pubkey) ?? key.pubkey;
  }
  const tables = route.addressLookupTableAddresses;
  const dexes = gate.dexProgramsPassed.map(d => d.programId);
  const addresses = [...new Set(route.swapInstruction.accounts.map(a => a.pubkey))].filter(k => k !== vault);
  const alts = tables.map((_, i) => {
    const keys = addresses.filter((_, index) => index % tables.length === i);
    const data = new Uint8Array(56 + 32 * keys.length);
    data[0] = 1;
    data.fill(255, 4, 12);
    keys.forEach((key, index) => data.set(new PublicKey(key).toBytes(), 56 + 32 * index));
    return data;
  });
  const state = {
    quotes: 0, inner: 0, outer: "", sent: 0, fullReads: 0, rpcRequests: 0, disagree: false, moved: false,
    changeAt: Infinity, stale: false, drift: false, reprice: false, tamper: false, noDex: false, low: false,
    fail: false, wrongMint: false, moreRent: false, wrongRoute: false, expired: false, bankSlot: SLOT,
  };
  const account = (owner: Address, lamports: bigint, data = new Uint8Array(0), executable = false) => ({
    owner, executable, data: [Buffer.from(data).toString("base64"), "base64"], lamports: lamports.toString(), rentEpoch: 0,
  });
  let quoted = original.outAmount;
  let amount = input.raw;
  let slippage = input.slippage;
  function read(key: Address, changed = false) {
    if (key === CREATOR) return account(SYSTEM_PROGRAM_ID, 100000000n);
    if (key === WSOL_MINT) {
      const mint = new Uint8Array(82);
      mint[44] = state.wrongMint ? 6 : 9;
      mint[45] = 1;
      return account(TOKEN_PROGRAM, 1461600n, mint);
    }
    if (key === JUPITER_AGGREGATOR_PROGRAM_ID || dexes.includes(key)) return account(SYSTEM_PROGRAM_ID, 1n, new Uint8Array(), true);
    const idx = tables.indexOf(key);
    if (idx >= 0) return account("AddressLookupTab1e1111111111111111111111111", 2000000n, alts[idx]!);
    const e = bank.read(key);
    return e ? account(e.owner, e.lamports + (key === vault && changed ? 1n : 0n), Uint8Array.from(e.data)) : null;
  }

  function simulate(keys: string[], tx: string) {
    if (keys.length === 1) state.outer = tx;
    if (keys.length === 3) state.inner++;
    const accounts = keys.map(key => {
      if (key === CREATOR) return account(SYSTEM_PROGRAM_ID, state.moreRent ? 90_000_000n : 95_000_000n);
      if (key === vault) return account(SYSTEM_PROGRAM_ID, 7_000_000_000n + (state.low ? 1n : BigInt(original.outAmount)));
      if (key !== source) return null;
      const e = bank.read(source)!;
      const data = Uint8Array.from(e.data);
      new DataView(data.buffer).setBigUint64(64, 12_230_000_000n - BigInt(amount), true);
      return account(e.owner, e.lamports, data);
    });
    return { err: state.fail && keys.length === 3 ? "InsufficientFunds" : null, logs: [], unitsConsumed: 130000, accounts: keys.length ? accounts : null };
  }
  const respond = (result: unknown) => new Response(JSON.stringify(result).replace(/"lamports":"(\d+)"/g, '"lamports":$1'), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

  const fetch: typeof globalThis.fetch = async (url, init) => {
    const address = new URL(String(url));
    if (address.hostname === "lite-api.jup.ag") {
      if (address.pathname.endsWith("/quote")) {
        state.quotes++;
        slippage = Number(address.searchParams.get("slippageBps"));
        amount = address.searchParams.get("amount")!;
        quoted = state.drift ? "10" : state.reprice ? (BigInt(original.outAmount) + 1n).toString() : original.outAmount;
        const q = structuredClone(original);
        if (state.noDex) q.routePlan[0]!.swapInfo.label = "Unverified";
        if (state.wrongRoute) q.routePlan[0]!.swapInfo.ammKey = RECIPIENT;
        return respond({ ...q, inAmount: amount, outAmount: quoted, slippageBps: slippage,
          otherAmountThreshold: minimumOutRaw(quoted, slippage).toString(), contextSlot: state.stale ? SLOT - 800 : SLOT });
      }
      const response = structuredClone(route);
      const bytes = Buffer.from(response.swapInstruction.data, "base64");
      bytes.writeBigUInt64LE(BigInt(amount) + (state.tamper ? 1n : 0n), bytes.length - 19);
      bytes.writeBigUInt64LE(BigInt(quoted), bytes.length - 11);
      bytes.writeUInt16LE(slippage, bytes.length - 3);
      response.swapInstruction.data = bytes.toString("base64");
      return respond(response);
    }
    if (!ENDPOINTS.includes(address.origin)) throw new Error("Unexpected transport");
    state.rpcRequests++;
    const body = JSON.parse(String(init?.body));
    const answer = ({ method, params, id }: { method: string; params: [string[] & string, { accounts?: { addresses: string[] } }]; id: string }) => {
      const context = { slot: state.bankSlot };
      const response = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "getGenesisHash": return response("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
        case "getMultipleAccounts": {
          state.bankSlot = Math.max(state.bankSlot, (params[1] as { minContextSlot?: number }).minContextSlot ?? 0);
          context.slot = state.bankSlot;
          if (params[0].length > 10 && address.origin === ENDPOINTS[0]) state.fullReads++;
          const changed = state.moved || state.fullReads >= state.changeAt || (state.disagree && address.origin === ENDPOINTS[1]);
          return response({ context, value: params[0].map(key => read(key, changed)) });
        }
        case "getEpochInfo": return response({ absoluteSlot: state.bankSlot, blockHeight: state.expired ? SLOT - 1 : SLOT - 300, epoch: 1, slotIndex: 0, slotsInEpoch: 432000 });
        case "getRecentPrioritizationFees": return response([{ slot: SLOT, prioritizationFee: 10000 }]);
        case "getLatestBlockhash": return response({ context, value: { blockhash: RECIPIENT, lastValidBlockHeight: SLOT - 140 } });
        case "simulateTransaction": return response({ context, value: simulate(params[1].accounts?.addresses ?? [], params[0]) });
        case "sendTransaction": state.sent++; throw new Error("No submissions in the fixture");
        default: throw new Error("Unexpected RPC method " + method);
      }
    };
    return respond(Array.isArray(body) ? body.map(answer) : answer(body));
  };
  const rpc = new SolanaRpc(ENDPOINTS, { fetch, retries: 0 });
  const client = createJupiterClient({ fetch, minIntervalMs: 0, maxRetries: 1 });
  return { rpc, client, fetch, input, state, vault, source, destination, multisig };
}
