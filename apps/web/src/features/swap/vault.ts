import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, AssetRef, Rpc } from "@opensquadron/contracts";
import { buildSimulationEnvelope } from "@opensquadron/decode";
import { associatedTokenAddress, signingLookupTable, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { squadronSnapshot } from "@opensquadron/squads";
import {
  assertSimulatedOutput, parseSwapGate, verifyVaultSwap, ASSOCIATED_TOKEN_PROGRAM_ID, JUPITER_AGGREGATOR_PROGRAM_ID, SYSTEM_PROGRAM_ID,
} from "@opensquadron/swap";
import evidence from "../../../../../proof/gates/s1.json" with { type: "json" };
import { proposalPda, sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { base64ToBytes } from "../../data/live/broadcast.ts";
import { spl } from "./model.ts";
import { CHANGED, ensureFresh, Stop, UNSAFE, verified } from "./quote.ts";
import type { Quote } from "./quote.ts";

const TOKEN = new Set([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
const INVALID = "The vault token accounts or decimals do not match. Check the selected assets.";
const FAILED = "The vault simulation failed. Check the SOL balance for account rent or refresh the quote.";
const EFFECTS = "Simulated balances do not match this swap. Signing is blocked.";

function publicKey(data: Uint8Array, at: number) {
  return new PublicKey(data.slice(at, at + 32)).toBase58();
}

function token(info: AccountInfo, asset: AssetRef, owner: Address, program: Address) {
  const data = base64ToBytes(info.dataB64);
  if (info.owner !== program || info.executable || data.length < 165 || data[108] !== 1 ||
      publicKey(data, 0) !== spl(asset) || publicKey(data, 32) !== owner) throw new Stop(INVALID);
  return new DataView(data.buffer, data.byteOffset, data.length).getBigUint64(64, true);
}

function mint(info: AccountInfo | null | undefined, asset: AssetRef) {
  if (!info || info.executable || !TOKEN.has(info.owner)) throw new Stop(INVALID);
  const data = base64ToBytes(info.dataB64);
  // Extended mints may have fees or hooks that change what the vault receives.
  if (data.length !== 82) throw new Stop("This mint uses extensions that cannot be checked for a swap.");
  if (data[44] !== asset.decimals || data[45] !== 1) throw new Stop(INVALID);
  return info.owner;
}

function systemAccount(a: AccountInfo | null | undefined) {
  if (!a || a.owner !== SYSTEM_PROGRAM_ID || a.executable || a.dataB64 !== "") throw new Stop(INVALID);
  return a;
}

/** Read all instruction accounts, including executable programs and extra writable accounts.
 * Pool prices can move between checks. Pin the signing inputs, vault balances and tables.
 */
export async function readVault(rpc: Rpc, quote: Quote, creator: Address, minSlot?: number) {
  ensureFresh(quote);
  const { input, env, built } = quote;
  const { multisig, vault, transactionPda, transactionIndex } = env;
  const { sourceAccount, destAccount } = built.decoded;
  const proposal = proposalPda(multisig, BigInt(transactionIndex));
  const pinned = [multisig, vault, creator, transactionPda, proposal, spl(input.sell), spl(input.buy),
    sourceAccount, destAccount, ...built.plan.lookupTables];
  const all = new Set(pinned);
  const writable = new Set<Address>();
  for (const ix of built.plan.instructions) {
    all.add(ix.programId);
    for (const key of ix.keys) {
      if (key.pubkey === creator || key.pubkey === multisig || key.pubkey === proposal || key.pubkey === transactionPda) throw new Stop(UNSAFE);
      if (key.isWritable) writable.add(key.pubkey);
      all.add(key.pubkey);
    }
  }
  if (all.size > 100 || pinned.length !== new Set(pinned).size) throw new Stop(UNSAFE);
  const addresses = [...all];
  const floor = Math.max(minSlot ?? 0, quote.snapshot.slot, quote.site?.slot ?? 0, input.sellAccount?.slot ?? 0);
  const { accounts, read, slot } = await verified(rpc, addresses, floor);
  if (quote.site && (quote.site.tables.length !== built.plan.lookupTables.length ||
      quote.site.tables.some(({ address, dataHash }, i) =>
        built.plan.lookupTables[i] !== address || read.accounts[addresses.indexOf(address)]?.dataHash !== dataHash))) {
    throw new Stop("A site lookup table changed. Ask the site for a new swap.");
  }
  const state = new Map(addresses.map((key, i) => [key, accounts[i]!]));
  const info = state.get(multisig);
  if (!info || state.get(proposal) || state.get(transactionPda)) throw new Stop(CHANGED);
  const squad = squadronSnapshot(info, [], [input.vaultIndex]);
  if (input.vault !== vault || squad.transactionIndex !== quote.snapshot.transactionIndex || squad.timeLockSec !== env.timeLockSec ||
      squad.threshold !== quote.snapshot.threshold || vaultPda(multisig, input.vaultIndex) !== vault) throw new Stop(CHANGED);
  if (!squad.members.some(m => m.key === creator && m.initiate)) throw new Stop("Connect a member who can propose.");
  const payer = systemAccount(state.get(creator));
  const native = systemAccount(state.get(vault));
  const programs = new Set([JUPITER_AGGREGATOR_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM, TOKEN_2022_PROGRAM, "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", ...built.dexProgramIds]);
  for (const key of [JUPITER_AGGREGATOR_PROGRAM_ID, ...built.dexProgramIds]) {
    if (!state.get(key)?.executable) throw new Stop(UNSAFE);
  }
  for (const a of accounts) {
    if (!a) continue;
    if (a.executable && (!programs.has(a.address) || writable.has(a.address))) throw new Stop(UNSAFE);
    if (writable.has(a.address) && a.address !== sourceAccount && a.address !== destAccount && TOKEN.has(a.owner)) {
      const data = base64ToBytes(a.dataB64);
      if (data.length >= 165 && publicKey(data, 32) === vault) throw new Stop(UNSAFE);
    }
  }

  function side(asset: AssetRef, address: Address) {
    const program = mint(state.get(spl(asset)), asset);
    if (associatedTokenAddress(vault, spl(asset), program) !== address) throw new Stop(INVALID);
    const account = state.get(address)!;
    const amount = account ? token(account, asset, vault, program) : 0n;
    if (asset.mint === "SOL" && amount !== 0n) throw new Stop("This vault holds wrapped SOL. Swapping native SOL would close that account.");
    return { program, address, asset, account, amount };
  }
  const sell = side(input.sell, sourceAccount);
  const buy = side(input.buy, destAccount);
  const selected = input.sellAccount;
  if (selected && (input.sell.mint === "SOL" || selected.address !== sell.address || selected.program !== sell.program)) {
    throw new Stop("The associated account changed. Refresh Assets and review the swap again.");
  }
  const available = input.sell.mint === "SOL" ? BigInt(native.lamports) : sell.amount;
  if (available < BigInt(input.raw)) {
    throw new Stop("The vault no longer has enough to sell this amount.");
  }
  if (available.toString() !== input.sellBalance) {
    throw new Stop("The source account balance differs from the amount shown. Refresh balances and review the swap again.");
  }
  const route = verifyVaultSwap({
    instructions: built.plan.instructions, policy: parseSwapGate(evidence), state, vault, quote: built.quote,
    context: {
      tokenAccounts: new Map([[sell.address, { ...input.sell, mint: spl(input.sell) }],
        [buy.address, { ...input.buy, mint: spl(input.buy) }]]),
    },
  });
  if (route.sellNative !== (input.sell.mint === "SOL") || route.buyNative !== (input.buy.mint === "SOL")) throw new Stop(UNSAFE);
  const tables = built.plan.lookupTables.map(k => signingLookupTable(state.get(k), k));
  const digest = sha256Hex(new TextEncoder().encode(JSON.stringify(pinned.map(k => {
    const a = state.get(k);
    return a && [k, a.owner, a.lamports, a.executable, a.dataB64];
  }))));
  return { native, sell, buy, tables, digest, slot, read, payer, state };
}

export type Vault = Awaited<ReturnType<typeof readVault>>;

/** Account rent stays in the vault's ATAs. Count that SOL on both sides of the simulation,
 * so an unwrap or an account creation cannot masquerade as swap output or slippage.
 */
function lamports(...accounts: (AccountInfo | null)[]) {
  return accounts.reduce((sum, a) => sum + BigInt(a?.lamports ?? "0"), 0n);
}

export async function simulate(rpc: Rpc, quote: Quote, vault: Vault, message: Uint8Array) {
  ensureFresh(quote);
  const { env, built } = quote;
  const { blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" });
  const envelope = buildSimulationEnvelope({
    vault: env.vault, feePayer: vault.payer.address, message, encoding: "compact", lookupTables: vault.tables, blockhash,
    prelude: { instructions: [], lookupTables: built.plan.lookupTables, computeUnitLimit: 1_400_000, heapBytes: built.recommendedHeapBytes },
  });
  const addresses = [env.vault, vault.sell.address, vault.buy.address];
  const result = await rpc.simulate(envelope, {
    sigVerify: false, replaceRecentBlockhash: true, accounts: addresses, commitment: "confirmed",
  });
  const post = result.accounts;
  if (result.err !== null || !post || post.length !== addresses.length || !Number.isSafeInteger(result.slot) ||
      result.slot < vault.slot || post.some((a, i) => a && (a.slot !== result.slot || a.address !== addresses[i]))) throw new Stop(FAILED);
  const measured = verifyEffects(vault, post, {
    raw: quote.input.raw, quoted: built.quotedOutRaw, minimum: built.frozenMinOutRaw,
    closesWrappedSol: !!built.swapInstructions.cleanupInstruction,
  });
  return { ...measured, slot: result.slot };
}

/** Minimal paired-account snapshot shared with approval and execution of stored swaps. */
export type SwapBalances = Pick<Vault, "native" | "sell" | "buy">;
export function verifyEffects(vault: SwapBalances, post: (AccountInfo | null)[], expected: {
  raw: string; quoted: string; minimum: string; closesWrappedSol: boolean;
}) {
  const [nativeAfter, sourceAfter, destinationAfter] = post;
  const native = systemAccount(nativeAfter);
  const delta = lamports(...post) - lamports(vault.native, vault.sell.account, vault.buy.account);

  function balance(after: AccountInfo | null | undefined, side: Vault["sell"]) {
    const nativeSol = side.asset.mint === "SOL";
    if (nativeSol && expected.closesWrappedSol) {
      if (after) throw new Stop(EFFECTS);
      return delta;
    }
    if (!after) throw new Stop(EFFECTS);
    const raw = token(after, side.asset, vault.native.address, side.program);
    if (nativeSol) {
      // A native sell may retain an empty wrapped SOL account. Only its rent can remain.
      const data = base64ToBytes(after.dataB64);
      const view = new DataView(data.buffer, data.byteOffset, data.length);
      if (side !== vault.sell || raw !== 0n || view.getUint32(109, true) !== 1 ||
          view.getBigUint64(113, true) !== BigInt(after.lamports)) throw new Stop(EFFECTS);
    }
    if (side.account) {
      const old = base64ToBytes(side.account.dataB64);
      const fresh = base64ToBytes(after.dataB64);
      // No delegation, close authority, extension or lamport change on an existing ATA.
      if (old.length !== fresh.length || side.account.lamports !== after.lamports ||
          old.some((b, i) => (i < 64 || i >= 72) && b !== fresh[i])) throw new Stop(EFFECTS);
    } else {
      const data = base64ToBytes(after.dataB64);
      if (data.slice(72, 76).some(Boolean) || data.slice(129, 133).some(Boolean)) throw new Stop(EFFECTS);
    }
    return nativeSol ? delta : raw - side.amount;
  }

  const sold = -balance(sourceAfter, vault.sell);
  const received = balance(destinationAfter, vault.buy);
  if (sold !== BigInt(expected.raw) || received <= 0n ||
      (vault.sell.asset.mint !== "SOL" && vault.buy.asset.mint !== "SOL" && delta !== 0n)) throw new Stop(EFFECTS);
  assertSimulatedOutput({ quotedOutRaw: expected.quoted, frozenMinOutRaw: expected.minimum, simulatedOutRaw: received });
  const rent = delta - (BigInt(native.lamports) - BigInt(vault.native.lamports));
  return { received: received.toString(), rent };
}
