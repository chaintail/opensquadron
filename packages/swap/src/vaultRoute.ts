/** Exact, single-path Jupiter messages which can be reviewed as one vault swap. */
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, Ix } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { decodeCanonicalBase64 } from "./bytes.ts";
import { decodeSwapDetails } from "./decode.ts";
import { assertDecodedVenuesAllowed, assertSwapInstructionProgramsAllowed } from "./gate.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID as ATA, DEFAULT_MAX_SLIPPAGE_BPS,
  JUPITER_AGGREGATOR_PROGRAM_ID as JUP, SYSTEM_PROGRAM_ID as SYSTEM,
  SwapRefusalError, USDC_MINT, WSOL_MINT,
} from "./types.ts";
import type { DecodedSwapDetails, JupiterQuoteResponse, SwapDecodeContext, SwapGatePolicy } from "./types.ts";

const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const TOKEN = TOKEN_PROGRAM;
const TAG = { "1DEX": 48, Byreal: 156, "Raydium CLMM": 26 } as const;
type Venue = keyof typeof TAG;
const ata = (owner: Address, mint: Address) => associatedTokenAddress(owner, mint, TOKEN);

function unsafe(reason: string): never {
  throw new SwapRefusalError({ code: "UNSAFE_INSTRUCTIONS", message: "The swap instructions do not match the vault route.", reason });
}

function unsupported(): never {
  throw new SwapRefusalError({ code: "ROUTE_UNAVAILABLE", message: "No verified single-path route for this swap." });
}

function equalKeys(keys: Ix["keys"], expected: Address[], flags: string, compactVault?: Address) {
  if (keys.length !== expected.length || flags.length !== keys.length) unsafe("accountCount");
  for (const [i, k] of keys.entries()) {
    // Compiled Solana messages coalesce all occurrences of the writable vault signer.
    const mask = k.pubkey === compactVault ? 3 : Number(flags[i]);
    if (k.pubkey !== expected[i] || k.isSigner !== Boolean(mask & 2) || k.isWritable !== Boolean(mask & 1)) {
      unsafe("accountRole");
    }
  }
}

function setupAndCleanup(ixs: readonly Ix[], swapAt: number, swap: DecodedSwapDetails, compactVault?: Address) {
  const vault = swap.user;
  const wsol = ata(vault, WSOL_MINT);
  const created = new Set<Address>();
  let wraps = false;
  for (let i = 0; i < swapAt; i++) {
    const ix = ixs[i]!;
    const data = decodeCanonicalBase64(ix.dataB64);
    if (ix.programId === ATA) {
      const mint = ix.keys[3]?.pubkey;
      if (!mint || created.has(mint) || (mint !== swap.destMint && mint !== WSOL_MINT) ||
          (mint === WSOL_MINT && swap.sourceMint !== mint && swap.destMint !== mint) ||
          (wraps && mint === WSOL_MINT) || !(data.length === 1 && data[0] === 1)) unsafe("ata");
      equalKeys(ix.keys, [vault, ata(vault, mint), vault, mint, SYSTEM, TOKEN], "310000", compactVault);
      created.add(mint);
    } else if (ix.programId === SYSTEM && !wraps && swap.sourceMint === WSOL_MINT) {
      if (data.length !== 12 || i + 1 >= swapAt) unsafe("wrap");
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (view.getUint32(0, true) !== 2 || view.getBigUint64(4, true) !== BigInt(swap.inAmountRaw)) unsafe("amount");
      equalKeys(ix.keys, [vault, wsol], "31", compactVault);
      const sync = ixs[++i]!;
      if (sync.programId !== TOKEN || sync.dataB64 !== "EQ==") unsafe("syncNative");
      equalKeys(sync.keys, [wsol], "1", compactVault);
      wraps = true;
    } else unsafe("setup");
  }
  const close = ixs[swapAt + 1];
  if (ixs.length > swapAt + 2 || (wraps && !close)) unsafe("cleanup");
  if (close) {
    if (close.programId !== TOKEN || close.dataB64 !== "CQ==" || (!wraps && swap.destMint !== WSOL_MINT)) unsafe("close");
    equalKeys(close.keys, [wsol, vault, vault], "112", compactVault);
  }
  return { sellNative: wraps, buyNative: Boolean(close && !wraps), created };
}

function path(swap: DecodedSwapDetails, data: Uint8Array, quote?: JupiterQuoteResponse, direct?: boolean) {
  const v2 = swap.variant.endsWith("_v2");
  const shared = swap.variant.startsWith("shared_");
  const at = (v2 ? 30 : 8) + Number(shared);
  const count = new DataView(data.buffer, data.byteOffset).getUint32(at, true);
  if (quote?.fetchedAt !== undefined && !v2) unsafe("downgrade");
  if (count !== 1 && count !== 2) unsupported();
  if (count === 2 && (!shared || direct)) unsupported();
  if (quote && quote.routePlan.length !== count) unsafe("quoteHops");
  const size = v2 ? 5 : 4;
  if (data.length !== at + 4 + size * count + (v2 ? 0 : 19)) unsafe("routeBytes");
  const labels: Venue[] = [];
  for (let i = 0; i < count; i++) {
    const pos = at + 4 + size * i;
    const label = (Object.keys(TAG) as Venue[]).find(l => TAG[l] === data[pos]);
    if (!label) unsafe("venueTag");
    if ((v2 ? data[pos + 1] !== 16 || data[pos + 2] !== 39 : data[pos + 1] !== 100) ||
        data[pos + size - 2] !== i || data[pos + size - 1] !== i + 1) unsupported();
    const hop = quote?.routePlan[i];
    if (hop && (hop.swapInfo.label !== label || (hop.bps ?? 10_000) !== 10_000 || (hop.percent ?? 100) !== 100)) {
      unsafe("quotePath");
    }
    labels.push(label);
  }
  if (count === 2 && !(labels[0] === "Byreal" && labels[1] === "Raydium CLMM")) unsupported();
  if (shared && labels[0] === "1DEX") unsupported();
  return { labels, shared, offset: shared ? (v2 ? 12 : 13) : (v2 ? 10 : 9), v2 };
}

// 1DEX's reserve and two input-denominated fee accounts are fixed for this pool.
// Do not infer a third party's token account from a user-supplied label.
const ONE_POOL = "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2";
const USDC_SIDE = [
  "AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7",
  "DhqdGGgkAnj8AYqh2zbb8JRS3bfZZ8j2JQTQZ739moCk",
  "52ZjrBJDGueUBegcdknHZcwa5bnAiJcAJ65hgymxDdRB",
] as const;
const SOL_SIDE = [
  "HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV",
  "GswwnegnBMWEuEsptDCBDmRB9YtG5zjetTSw7RunUQMY",
  "DuFXxPxAyJhHj4gMpE8As1Ta4nSSVXv8xfEDRrWQmJ9G",
] as const;

type State = ReadonlyMap<Address, AccountInfo | null>;

function bytes(state: State, key: Address, owner: Address) {
  const a = state.get(key);
  if (!a || a.address !== key || a.owner !== owner || a.executable) unsafe("accountOwner");
  return decodeCanonicalBase64(a.dataB64);
}

function pubkey(data: Uint8Array, pos: number) {
  if (data.length < pos + 32) unsafe("accountSize");
  return new PublicKey(data.slice(pos, pos + 32)).toBase58();
}

function token(state: State, account: Address, mint: Address, vault: Address, owner?: Address) {
  const data = bytes(state, account, TOKEN);
  if (data.length !== 165 || data[108] !== 1 || pubkey(data, 0) !== mint || pubkey(data, 32) === vault ||
      (owner && pubkey(data, 32) !== owner)) unsafe("tokenOwner");
}

interface Hop {
  keys: Ix["keys"]; venue: Venue; program: Address; actor: Address; from: Address; to: Address;
  vault: Address; compactVault: Address | undefined; state: State | undefined;
}

function oneDex({ keys, program, actor, from, to, vault, compactVault, state }: Hop) {
  if (from === to || ![USDC_MINT, WSOL_MINT].includes(from) || ![USDC_MINT, WSOL_MINT].includes(to)) unsupported();
  const [reserve, fee, referral] = from === USDC_MINT ? USDC_SIDE : SOL_SIDE;
  const [out] = to === USDC_MINT ? USDC_SIDE : SOL_SIDE;
  equalKeys(keys, [
    program, "5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki", ONE_POOL,
    "Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM", reserve, out, actor,
    ata(actor, from), ata(actor, to), fee, referral, TOKEN,
  ], "001011111110", compactVault);
  if (state) {
    bytes(state, ONE_POOL, program);
    for (const k of [reserve, fee, referral]) token(state, k, from, vault);
    token(state, out, to, vault);
  }
  return ONE_POOL;
}

const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const BYREAL_EXTRA = new Map<Address, Address>([
  [USDC_MINT, "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX"],
  [USDT, "HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM"],
  [WSOL_MINT, "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"],
]);

function pda(program: Address, seed: string, ...values: (Address | Uint8Array)[]) {
  const args = values.map(v => typeof v === "string" ? new PublicKey(v).toBytes() : v);
  return PublicKey.findProgramAddressSync([new TextEncoder().encode(seed), ...args], new PublicKey(program))[0].toBase58();
}

function compareKeys(a: Address, b: Address) {
  const left = new PublicKey(a).toBytes();
  const right = new PublicKey(b).toBytes();
  const pos = left.findIndex((byte, i) => byte !== right[i]);
  return pos < 0 ? 0 : left[pos]! - right[pos]!;
}

function concentrated({ keys, program, venue, actor, from, to, vault, compactVault, state }: Hop) {
  const byreal = venue === "Byreal";
  if (keys.length !== (byreal ? 21 : 15)) unsafe("hopSize");
  const config = keys[2]!.pubkey;
  const [mint0, mint1] = compareKeys(from, to) < 0 ? [from, to] : [to, from];
  const pool = pda(program, "pool", config, mint0, mint1);
  const reserve = pda(program, "pool_vault", pool, from);
  const output = pda(program, "pool_vault", pool, to);
  // Raydium also has older pools with a non-PDA observation account.
  const observation = byreal ? pda(program, "observation", pool) : keys[8]!.pubkey;
  const bitmap = pda(program, "pool_tick_array_bitmap_extension", pool);
  const ticks = (byreal ? [15, 16, 17] : [10, 12, 13]).map(i => keys[i]!.pubkey);
  const [first, second, third] = ticks;
  const base = [program, actor, config, pool, ata(actor, from), ata(actor, to), reserve, output, observation, TOKEN];
  const dynamic = [config, pool, reserve, output, observation, bitmap, ...ticks];
  if (new Set(dynamic).size !== dynamic.length || dynamic.some(k => k === vault || base.slice(0, 2).includes(k) ||
      k === base[4] || k === base[5] || k === from || k === to || k === JUP || k === TOKEN)) unsafe("poolAlias");
  if (byreal) {
    const extra0 = BYREAL_EXTRA.get(mint0);
    const extra1 = BYREAL_EXTRA.get(mint1);
    if (!extra0 || !extra1) unsupported();
    equalKeys(keys, [...base, TOKEN_2022_PROGRAM, MEMO, from, to, bitmap, ...ticks, extra0, extra1, JUP],
      "000111111000000111000", compactVault);
  } else {
    equalKeys(keys, [...base, first!, bitmap, second!, third!, JUP], "000111111011110", compactVault);
  }
  if (state) {
    const poolData = bytes(state, pool, program);
    bytes(state, config, program);
    bytes(state, observation, program);
    if (!byreal && pubkey(poolData, 201) !== observation) unsafe("observation");
    token(state, reserve, from, vault, pool);
    token(state, output, to, vault, pool);
    for (const tick of ticks) {
      const data = bytes(state, tick, program);
      if (data.length < 44 || pubkey(data, 8) !== pool ||
          pda(program, "tick_array", pool, data.slice(40, 44).reverse()) !== tick) unsafe("tick");
    }
    // An extension may be absent until the first tick outside the base bitmap.
    if (state.get(bitmap)) bytes(state, bitmap, program);
  }
  return pool;
}

export interface VerifyVaultSwapInput {
  readonly instructions: readonly Ix[];
  readonly vault: Address;
  readonly context: SwapDecodeContext;
  readonly policy: SwapGatePolicy;
  /** Set for a Squads compact message, which merges all instances of each key. */
  readonly compiled?: boolean;
  /** Must be supplied by the caller's paired RPC read before signing. */
  readonly state?: State;
  readonly quote?: JupiterQuoteResponse;
  readonly direct?: boolean;
}

/** A per-instruction decode alone never authorizes a vault swap. Verify the complete
 * instruction sequence, all DEX account roles and the path bound into the actual bytes.
 */
export function verifyVaultSwap(input: VerifyVaultSwapInput) {
  const { instructions, vault, context, policy, quote, state } = input;
  const index = instructions.findIndex(ix => ix.programId === JUP);
  const ix = instructions[index];
  if (!ix) unsafe("missingSwap");
  const swap = decodeSwapDetails(ix, context);
  if (!swap || swap.user !== vault || (swap.sourceTokenProgram ?? TOKEN) !== TOKEN || swap.destTokenProgram !== TOKEN ||
      swap.sourceAccount !== ata(vault, swap.sourceMint) || swap.destAccount !== ata(vault, swap.destMint) ||
      swap.slippageBps > DEFAULT_MAX_SLIPPAGE_BPS || BigInt(swap.minBuyAmountRaw) === 0n) unsafe("swap");
  const compiled = input.compiled ? vault : undefined;
  const native = setupAndCleanup(instructions, index, swap, compiled);
  const { labels, shared, offset, v2 } = path(swap, decodeCanonicalBase64(ix.dataB64), quote, input.direct);
  const keys = ix.keys.map(k => k.pubkey);
  assertDecodedVenuesAllowed(swap.venues, labels, policy);
  const programs = assertSwapInstructionProgramsAllowed(keys, labels, policy);
  const actor = shared ? keys[v2 ? 0 : 1]! : vault;
  const user = ix.keys[Number(shared) + Number(!v2)]!;
  if (user.isWritable !== Boolean(compiled) || (shared && !v2 && keys[10] !== JUP)) unsafe("vaultFlags");
  if (quote && (quote.inAmount !== swap.inAmountRaw || quote.outAmount !== swap.quotedOutAmountRaw ||
      quote.slippageBps !== swap.slippageBps || quote.inputMint !== swap.sourceMint || quote.outputMint !== swap.destMint)) {
    unsafe("quoteAmounts");
  }
  if (state) {
    for (const id of [JUP, ...programs]) if (!state.get(id)?.executable) unsafe("program");
    for (const instruction of instructions) {
      for (const key of instruction.keys) {
        if (!state.has(key.pubkey)) unsafe("missingRead");
        const info = state.get(key.pubkey);
        if (info && key.isWritable && info.executable) unsafe("programWritable");
      }
    }
    for (const [account, mint] of [[swap.sourceAccount, swap.sourceMint], [swap.destAccount, swap.destMint]] as const) {
      const data = bytes(state, mint, TOKEN);
      if (data.length !== 82 || data[45] !== 1) unsafe("mint");
      const nativeSide = mint === WSOL_MINT && (native.sellNative || native.buyNative);
      if (nativeSide && data[44] !== 9) unsafe("nativeDecimals");
      if (!state.get(account)) {
        if (!native.created.has(mint) || (account === swap.sourceAccount && !native.sellNative)) unsafe("missingAccount");
      } else {
        const raw = bytes(state, account, TOKEN);
        if (raw.length !== 165 || raw[108] !== 1 || pubkey(raw, 0) !== mint || pubkey(raw, 32) !== vault ||
            raw.slice(72, 76).some(Boolean) || raw.slice(129, 133).some(Boolean)) unsafe("vaultToken");
        const balance = new DataView(raw.buffer, raw.byteOffset).getBigUint64(64, true);
        if (nativeSide && balance !== 0n) unsafe("wrappedBalance");
        if (!nativeSide && account === swap.sourceAccount && balance < BigInt(swap.inAmountRaw)) unsafe("balance");
      }
    }
  }
  let at = offset;
  let from = swap.sourceMint;
  let amount = swap.inAmountRaw;
  for (const [i, venue] of labels.entries()) {
    const last = i + 1 === labels.length;
    const to = last ? swap.destMint : keys[at + 13]!;
    if (!to || to === from || (!last && (to === swap.sourceMint || to === swap.destMint))) unsafe("middleMint");
    const program = policy.allowedDexes.find(d => d.label === venue)?.programId;
    if (!program) unsafe("program");
    const n = venue === "1DEX" ? 12 : venue === "Byreal" ? 21 : 15;
    const hop = { keys: ix.keys.slice(at, at + n), program, venue, actor, from, to, vault, compactVault: compiled, state };
    const pool = venue === "1DEX" ? oneDex(hop) : concentrated(hop);
    if (state && shared) {
      token(state, ata(actor, from), from, vault, actor);
      token(state, ata(actor, to), to, vault, actor);
    }
    const info = quote?.routePlan[i]?.swapInfo;
    if (info && (info.ammKey !== pool || info.inputMint !== from || info.outputMint !== to ||
        info.inAmount !== amount || (last && info.outAmount !== swap.quotedOutAmountRaw))) unsafe("quotedPool");
    if (info) amount = info.outAmount;
    from = to;
    at += n;
  }
  if (at !== keys.length) unsafe("extraKeys");
  return { swap, labels, programs, ...native };
}
