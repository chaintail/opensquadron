import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { AddressLookupTableAccount, VersionedMessage } from "@solana/web3.js";
import type { Address, AssetRef, Ix, Rpc } from "@opensquadron/contracts";
import { draftPath } from "@opensquadron/contracts/agentic";
import { fromRaw } from "@opensquadron/risk";
import { signingLookupTable } from "@opensquadron/solana";
import {
  buildSwapPlanFromQuote, COMPUTE_BUDGET_PROGRAM_ID, JUPITER_AGGREGATOR_PROGRAM_ID,
  MAX_SOLANA_PACKET_BYTES, MAX_SOLANA_TX_ACCOUNTS, parseSwapGate, verifyVaultSwap,
} from "@opensquadron/swap";
import type { JupiterSwapClient } from "@opensquadron/swap";
import { sha256Hex, vaultPda } from "@opensquadron/txcheck";
import evidence from "../../../../../proof/gates/s1.json" with { type: "json" };
import { amountOf, SLIPPAGES, spl } from "./model.ts";
import type { Choice, SwapInput } from "./model.ts";
import { DIFFERENT, ensureFresh, loadQuote, Stop, UNSAFE, verified, verifyReprice } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { instructionHash, sameVenues, siteCurrent } from "./siteGuard.ts";
import type { SiteGrant } from "./siteGuard.ts";

export interface SiteRequest extends SiteGrant {
  readonly multisig: Address;
  readonly vaultIndex: number;
  readonly vaultAddress: Address;
  readonly transaction: string;
}

const unsafe = () => new Stop("This request isn't a supported vault swap. Ask the site for a new transaction.");

function current(grant: SiteGrant) {
  if (!siteCurrent(grant)) throw new Stop("This site request ended. Ask the site for a new request.");
}

function unpack(message: VersionedMessage, tables: AddressLookupTableAccount[]) {
  const keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
  const addresses = Array.from({ length: keys.length }, (_, i) => keys.get(i)!.toBase58());
  if (new Set(addresses).size !== addresses.length || addresses.length > MAX_SOLANA_TX_ACCOUNTS) throw unsafe();
  const used = new Set<number>();
  const instructions: Ix[] = message.compiledInstructions.map(ix => {
    const id = ix.programIdIndex;
    if (id >= message.staticAccountKeys.length || message.isAccountSigner(id) || message.isAccountWritable(id)) throw unsafe();
    used.add(id);
    return {
      programId: addresses[id]!, dataB64: Buffer.from(ix.data).toString("base64"),
      keys: ix.accountKeyIndexes.map(index => {
        if (index >= addresses.length) throw unsafe();
        used.add(index);
        return { pubkey: addresses[index]!, isSigner: message.isAccountSigner(index), isWritable: message.isAccountWritable(index) };
      }),
    };
  });
  if (used.size !== addresses.length) throw unsafe();
  return { instructions, addresses };
}

// Compute budgets belong to an outer transaction. It is safe to display an
// otherwise verified swap, but never silently drop these instructions and submit.
function splitBudget(instructions: Ix[]) {
  const seen = new Set<number>();
  for (const ix of instructions) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM_ID) break;
    const d = Buffer.from(ix.dataB64, "base64");
    const tag = d[0]!;
    if (ix.keys.length || seen.has(tag) || !(
      (tag === 2 && d.length === 5 && d.readUInt32LE(1) > 0 && d.readUInt32LE(1) <= 1_400_000) ||
      (tag === 3 && d.length === 9)
    )) throw unsafe();
    seen.add(tag);
  }
  const body = instructions.slice(seen.size);
  if (body.some(ix => ix.programId === COMPUTE_BUDGET_PROGRAM_ID) ||
      body.filter(ix => ix.programId === JUPITER_AGGREGATOR_PROGRAM_ID).length !== 1) throw unsafe();
  return { body, separateOnly: seen.size !== 0 };
}

/** WEB-22 checks the bounded wire frame before dispatch. Re-derive the
 * identities and actual message here. The companion supplies no account data. */
export async function resolveSite(rpc: Rpc, request: SiteRequest, choices: Choice[]) {
  const { multisig, vaultAddress: vault, vaultIndex, transaction, origin, receivedAt, isCurrent } = request;
  const grant = { origin, receivedAt, isCurrent };
  current(grant);
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin ||
      !Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255 || vaultPda(multisig, vaultIndex) !== vault ||
      !transaction || transaction.length > Math.ceil(MAX_SOLANA_PACKET_BYTES / 3) * 4) throw unsafe();
  const bytes = Buffer.from(transaction, "base64");
  if (bytes.length > MAX_SOLANA_PACKET_BYTES || bytes.toString("base64") !== transaction) throw unsafe();
  const tx = VersionedTransaction.deserialize(bytes);
  const { message } = tx;
  const refs = message.addressTableLookups;
  if (tx.signatures.length !== 1 || tx.signatures[0]!.some(Boolean) || message.header.numRequiredSignatures !== 1 ||
      message.header.numReadonlySignedAccounts !== 0 || message.staticAccountKeys[0]?.toBase58() !== vault ||
      !message.compiledInstructions.length || message.compiledInstructions.length > 8 ||
      refs.length > 4 || Buffer.from(tx.serialize()).toString("base64") !== transaction) throw unsafe();
  const ids = refs.map(t => t.accountKey.toBase58());
  if (new Set(ids).size !== refs.length) throw unsafe();
  const lookups = ids.length ? await verified(rpc, ids) : null;
  current(grant);
  const tables = refs.map((ref, i) => {
    const info = lookups!.accounts[i]!;
    const table = signingLookupTable(info, ids[i]!);
    const indices = [...ref.writableIndexes, ...ref.readonlyIndexes];
    const { lastExtendedSlot, lastExtendedSlotStartIndex, addresses } = table.state;
    if (!indices.length || new Set(indices).size !== indices.length || lastExtendedSlot > info.slot ||
        indices.some(idx => idx >= addresses.length || (lastExtendedSlot === info.slot && idx >= lastExtendedSlotStartIndex))) {
      throw unsafe();
    }
    return table;
  });
  const { instructions, addresses } = unpack(message, tables);
  const { body, separateOnly } = splitBudget(instructions);
  const all = [...ids, ...addresses, multisig];
  if (new Set(all).size !== all.length) throw unsafe();
  const { read, accounts, slot } = await verified(rpc, all, lookups?.slot);
  current(grant);
  const pinned = ids.map((address, i) => {
    const dataHash = read.accounts[i]!.dataHash;
    if (dataHash !== lookups!.read.accounts[i]?.dataHash) throw unsafe();
    signingLookupTable(accounts[i], address);
    return { address, dataHash };
  });
  const state = new Map(all.map((key, i) => [key, accounts[i]!]));
  const assets = new Map<Address, AssetRef>(choices.map(({ asset }) => [spl(asset), { ...asset, mint: spl(asset) }]));
  const route = verifyVaultSwap({
    instructions: body, compiled: true, vault, context: { assets }, state, policy: parseSwapGate(evidence),
  });
  const { swap, labels, sellNative, buyNative } = route;
  const sell = choices.find(c => c.asset.mint === (sellNative ? "SOL" : swap.sourceMint));
  const buy = choices.find(c => c.asset.mint === (buyNative ? "SOL" : swap.destMint));
  if (!swap.variant.endsWith("_v2") || !sell || !buy || buy.sourceProblem ||
      [sell, buy].some(c => c.totalRaw !== undefined && c.totalRaw !== c.raw) ||
      (sell.account && sell.account.address !== swap.sourceAccount) ||
      !SLIPPAGES.includes(swap.slippageBps) || swap.sourceMint === swap.destMint ||
      amountOf(fromRaw(swap.inAmountRaw, sell.asset.decimals), sell).raw !== swap.inAmountRaw) throw unsafe();
  for (const { asset } of [sell, buy]) {
    const mint = state.get(spl(asset));
    if (!mint || Buffer.from(mint.dataB64, "base64")[44] !== asset.decimals) throw unsafe();
  }
  const input: SwapInput = {
    multisig, vaultIndex, vault, sell: sell.asset, sellBalance: sell.raw, ...(sell.account && { sellAccount: sell.account }), buy: buy.asset,
    raw: swap.inAmountRaw, slippage: swap.slippageBps,
  };
  const site = { ...grant, requestHash: sha256Hex(bytes), instructionHash: instructionHash(body), slot, tables: pinned, labels };
  const data = body.find(ix => ix.programId === JUPITER_AGGREGATOR_PROGRAM_ID)!.dataB64;
  return { site, input, data, out: swap.quotedOutAmountRaw, minimum: swap.minBuyAmountRaw, separateOnly };
}

export type SiteTerms = Awaited<ReturnType<typeof resolveSite>>;

export async function siteQuote(rpc: Rpc, terms: SiteTerms, client: JupiterSwapClient): Promise<Quote> {
  const { site, input, data, out, minimum } = terms;
  current(site);
  if (terms.separateOnly) throw unsafe();
  const live = await loadQuote(rpc, input, sameVenues(client, site), site.slot);
  current(site);
  const { quote, swapInstructions } = live.built;
  if (!swapInstructions.swapInstruction) throw new Stop(DIFFERENT);
  // The fresh build supplies the uncompiled per-use key flags, never new
  // execution terms. Reconstruct the site's amounts, bytes and ALT identities,
  // then compare *all* compiled instructions to the original message.
  const built = buildSwapPlanFromQuote({
    policy: parseSwapGate(evidence),
    request: { env: live.env, sell: input.sell, buy: input.buy, sellAmount: input.raw,
      maxSlippageBps: input.slippage, minBuyAmount: minimum, onlyDirectRoutes: site.labels.length === 1 },
    quote: { ...quote, outAmount: out, otherAmountThreshold: minimum, routePlan: quote.routePlan.map((hop, i) =>
      i === quote.routePlan.length - 1 ? { ...hop, swapInfo: { ...hop.swapInfo, outAmount: out } } : hop) },
    swapInstructions: { ...swapInstructions, swapInstruction: { ...swapInstructions.swapInstruction, data },
      addressLookupTableAddresses: site.tables.map(t => t.address) },
  });
  verifyReprice(built, live.built, true);
  const reconstructed = new TransactionMessage({
    payerKey: new PublicKey(input.vault), recentBlockhash: PublicKey.default.toBase58(),
    instructions: built.plan.instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, "base64"),
      keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
    })),
  }).compileToLegacyMessage();
  if (instructionHash(unpack(reconstructed, []).instructions) !== site.instructionHash) throw new Stop(DIFFERENT);
  const action = built.plan.actions[0];
  if (action?.kind !== "swap" || built.frozenMinOutRaw !== minimum || built.quotedOutRaw !== out) throw new Stop(UNSAFE);
  const result = { ...live, built, action, site: { ...site, marketOutRaw: quote.outAmount } };
  ensureFresh(result);
  return result;
}

export function separateSwap({ site, input }: SiteTerms) {
  current(site);
  const { vault, vaultIndex, multisig, sell, buy, raw, slippage } = input;
  if (vaultPda(multisig, vaultIndex) !== vault) throw unsafe();
  const path = draftPath(multisig, { tool: "draft_swap", args: {
    multisig, vaultIndex, sellMint: sell.mint, buyMint: buy.mint, sellAmount: fromRaw(raw, sell.decimals), maxSlippageBps: slippage,
  } });
  return path.replace("/draft#", "/swap#") + "&expiresAt=" + (Date.now() + 120_000);
}
