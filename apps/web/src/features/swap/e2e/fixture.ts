/** Offline transport only. Replay anonymous V2 builds against the local Send bank.
 * v2/*.json are byte-identical copies of the unsigned samples in packages/swap/test/v2.
 * Test data stays local to this app, outside the production dependency graph.
 * Both RPC labels read the same test bank. No external network requests or persistent keys.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { associatedTokenAddress, SolanaRpc, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createJupiterClient, JUPITER_AGGREGATOR_PROGRAM_ID, JUPITER_BUILD_URL, SYSTEM_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { createBank } from "../../send/dev/bank.ts";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { USDC, SOL } from "../model.ts";
import { verifySignedTransaction } from "../../sign/intent.ts";
import { poolState } from "./pools.ts";
import direct from "./v2/direct-1dex.json" with { type: "json" };
import shared from "./v2/all.json" with { type: "json" };
import native from "./v2/direct-1dex-reverse.json" with { type: "json" };
import gate from "../../../../../../proof/gates/s1.json" with { type: "json" };

export const ENDPOINTS = ["https://one.test", "https://two.example"];
export const CREATOR = TREASURER;
export const SLOT = 400_000_000;

export function fixture(routed = false, creator = CREATOR, reverse = false, sample?: typeof direct, usdc = 12_230_000_000n) {
  const bank = createBank({
    createKey: RECIPIENT, threshold: 1, timeLock: 60, members: [{ key: creator, mask: 7 }], rentCollector: null,
    vaultLamports: 7_000_000_000n, tokens: [{ mint: USDC_MINT, decimals: 6, raw: usdc }],
  });
  const { vault, multisig } = bank;
  const input = {
    multisig, vault, vaultIndex: 0, sellBalance: reverse ? "7000000000" : usdc.toString(),
    sell: reverse ? SOL : USDC, buy: reverse ? USDC : SOL, raw: reverse ? "10000000" : "2000000", slippage: 50,
  };
  const source = associatedTokenAddress(vault, reverse ? WSOL_MINT : USDC_MINT);
  const destination = associatedTokenAddress(vault, reverse ? USDC_MINT : WSOL_MINT);
  const original = sample ?? (routed ? shared : reverse ? native : direct);
  const route = structuredClone(original);
  if (route.swapInstruction.accounts[routed ? 1 : 0]!.pubkey !== vault) throw new Error("Different fixture vault.");
  const pools = poolState(route.swapInstruction.accounts, routed, reverse);
  const tables = Object.keys(route.addressesByLookupTableAddress);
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
    wrongProgram: false, wrongToken: false, wrongTick: false, forgedTable: false, changedInstruction: false,
    signature: "", wire: "", statusReads: 0, splitStatus: false, genesis: 0, wrongGenesis: false, future: false, badCluster: false,
    fail: false, wrongMint: false, moreRent: false, wrongRoute: false, expired: false, bankSlot: SLOT,
    sourceChanged: false, requestedAmount: "",
    requestedLimits: [] as (string | null)[], rejectLimit: -1, replaceLimit: -1,
    onRead: undefined as ((request: "quote" | "status") => void) | undefined,
  };
  const account = (owner: Address, lamports: bigint, data = new Uint8Array(0), executable = false) => ({
    owner, executable, data: [Buffer.from(data).toString("base64"), "base64"], lamports: lamports.toString(), rentEpoch: 0,
  });
  let quoted = original.outAmount;
  let amount = input.raw;
  let slippage = input.slippage;
  function read(key: Address, changed = false) {
    if (key === creator) return account(SYSTEM_PROGRAM_ID, 100000000n);
    if (key === WSOL_MINT) {
      const mint = new Uint8Array(82);
      mint[44] = state.wrongMint ? 6 : 9;
      mint[45] = 1;
      return account(TOKEN_PROGRAM, 1461600n, mint);
    }
    if (key === JUPITER_AGGREGATOR_PROGRAM_ID || dexes.includes(key)) return account(SYSTEM_PROGRAM_ID, 1n, new Uint8Array(), true);
    const extra = pools.get(key);
    if (extra) {
      const data = Uint8Array.from(extra.data);
      if (state.wrongToken && extra.owner === TOKEN_PROGRAM) data.set(new PublicKey(vault).toBytes(), 32);
      if (state.wrongTick && data.length === 48) data[41] = data[41]! ^ 1;
      return account(state.wrongProgram ? SYSTEM_PROGRAM_ID : extra.owner, 10000000n, data);
    }
    const idx = tables.indexOf(key);
    if (idx >= 0) return account("AddressLookupTab1e1111111111111111111111111", 2000000n, state.forgedTable ? new Uint8Array() : alts[idx]!);
    const e = bank.read(key);
    if (e && key === source && state.sourceChanged) {
      const data = Uint8Array.from(e.data);
      new DataView(data.buffer).setBigUint64(64, usdc + 1n, true);
      return account(e.owner, e.lamports, data);
    }
    return e ? account(e.owner, e.lamports + (key === vault && changed ? 1n : 0n), Uint8Array.from(e.data)) : null;
  }

  function simulate(keys: string[], tx: string) {
    if (keys.length === 1) state.outer = tx;
    if (keys.length === 3) state.inner++;
    const accounts = keys.map(key => {
      if (key === creator) return account(SYSTEM_PROGRAM_ID, state.moreRent ? 90_000_000n : 95_000_000n);
      const proceeds = state.low ? 1n : BigInt(original.outAmount);
      if (key === vault) return account(SYSTEM_PROGRAM_ID, 7_000_000_000n + (reverse ? -BigInt(amount) : proceeds));
      if (reverse) {
        if (key !== destination) return null;
        const e = bank.read(destination)!;
        const data = Uint8Array.from(e.data);
        new DataView(data.buffer).setBigUint64(64, usdc + proceeds, true);
        return account(e.owner, e.lamports, data);
      }
      if (key !== source) return null;
      const e = bank.read(source)!;
      const data = Uint8Array.from(e.data);
      new DataView(data.buffer).setBigUint64(64, usdc - BigInt(amount), true);
      return account(e.owner, e.lamports, data);
    });
    return { err: state.fail && keys.length === 3 ? "InsufficientFunds" : null, logs: [], unitsConsumed: 130000, accounts: keys.length ? accounts : null };
  }
  const respond = (result: unknown) => new Response(JSON.stringify(result).replace(/"lamports":"(\d+)"/g, '"lamports":$1'), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

  const fetch: typeof globalThis.fetch = async (url, init) => {
    const address = new URL(String(url));
    if (address.origin + address.pathname === JUPITER_BUILD_URL) {
      if (init?.method !== "GET" || address.searchParams.get("taker") !== vault || init.credentials !== "omit" ||
          address.searchParams.get("inputMint") !== original.inputMint ||
          address.searchParams.get("outputMint") !== original.outputMint) throw new Error("Unexpected request");
      state.quotes++;
      state.onRead?.("quote");
      state.requestedLimits.push(address.searchParams.get("slippageBps"));
      slippage = Number(address.searchParams.get("slippageBps"));
      if (state.rejectLimit === slippage) return new Response("Unsupported limit", { status: 400 });
      if (state.replaceLimit >= 0) slippage = state.replaceLimit;
      amount = address.searchParams.get("amount")!;
      state.requestedAmount = amount;
      quoted = state.drift ? "10" : state.reprice ? (BigInt(original.outAmount) + 1n).toString() : original.outAmount;
      const response = structuredClone(route);
      const stamp = Date.now() + (state.stale ? -60_000 : state.future ? 60_000 : 0);
      response.blockhashWithMetadata.fetchedAt = { secs_since_epoch: Math.floor(stamp / 1000), nanos_since_epoch: stamp % 1000 * 1_000_000 };
      const first = response.routePlan[0]!.swapInfo;
      if (state.noDex) first.label = "Unverified";
      if (state.wrongRoute) first.ammKey = RECIPIENT;
      if (state.changedInstruction) response.setupInstructions = [];
      first.inAmount = amount;
      response.routePlan.at(-1)!.swapInfo.outAmount = quoted;
      const bytes = Buffer.from(response.swapInstruction.data, "base64");
      const start = routed ? 9 : 8;
      bytes.writeBigUInt64LE(BigInt(amount) + (state.tamper ? 1n : 0n), start);
      bytes.writeBigUInt64LE(BigInt(quoted), start + 8);
      bytes.writeUInt16LE(slippage, start + 16);
      response.swapInstruction.data = bytes.toString("base64");
      const threshold = BigInt(quoted) - BigInt(quoted) * BigInt(slippage) / 10000n;
      return respond({ ...response, inAmount: amount, outAmount: quoted, slippageBps: slippage,
        otherAmountThreshold: threshold.toString() });
    }
    if (!ENDPOINTS.includes(address.origin)) throw new Error("Unexpected transport");
    state.rpcRequests++;
    const body = JSON.parse(String(init?.body));
    const answer = async ({ method, params, id }: { method: string; params: [string[] & string, { accounts?: { addresses: string[] } }]; id: string }) => {
      const context = { slot: state.bankSlot };
      const response = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "getGenesisHash":
          state.genesis++;
          return response((state.wrongGenesis || state.badCluster && state.genesis > 2) && address.origin === ENDPOINTS[1] ? RECIPIENT : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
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
        case "sendTransaction": {
          const wire = String(params[0]);
          if (state.wire && state.wire !== wire) throw new Error("Different second proposal.");
          if (!state.wire) {
            const checked = verifySignedTransaction(Buffer.from(state.outer, "base64"), Buffer.from(wire, "base64"), creator);
            if (!checked.ok) throw new Error("Local bank refused the signature.");
            state.wire = wire;
            state.sent++;
            state.signature = await bank.rpc.send(wire);
          }
          return response(state.signature);
        }
        case "getSignatureStatuses": {
          state.statusReads++;
          state.onRead?.("status");
          return response({ context, value: params[0].map(value => value === state.signature ?
            { slot: state.bankSlot, confirmations: 2, confirmationStatus: "confirmed",
              err: state.splitStatus && address.origin === ENDPOINTS[1] ? "InstructionError" : null } : null) });
        }
        default: throw new Error("Unexpected RPC method " + method);
      }
    };
    return respond(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
  };
  const rpc = new SolanaRpc(ENDPOINTS, { fetch, retries: 0 });
  const client = createJupiterClient({ fetch, minIntervalMs: 0, maxRetries: 1, now: () => 0, sleep: async () => {} });
  return { rpc, client, fetch, input, state, vault, source, destination, multisig };
}
