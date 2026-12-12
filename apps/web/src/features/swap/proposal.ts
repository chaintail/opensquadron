import { utils } from "@sqds/multisig";
import { PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import type { Address, AssetRef, PreparedTx, Rpc, SignIntent } from "@opensquadron/contracts";
import { decompileStoredMessage } from "@opensquadron/decode";
import { fromRaw } from "@opensquadron/risk";
import { forgetSharedReads } from "@opensquadron/solana";
import { createSquadsWriteBuilders, SigningReadError } from "@opensquadron/squads";
import { verifyVaultSwap, parseSwapGate } from "@opensquadron/swap";
import type { JupiterSwapClient, SwapAction } from "@opensquadron/swap";
import evidence from "../../../../../proof/gates/s1.json" with { type: "json" };
import { encodeVaultMessage, sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { base64ToBytes } from "../../data/live/broadcast.ts";
import { instructionHash } from "./siteGuard.ts";
import { spl } from "./model.ts";
import { CHANGED, checkDrift, ensureFresh, Stop, UNSAFE } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { readVault, simulate } from "./vault.ts";
import type { Vault } from "./vault.ts";

// The Squads builder tries an inline message first, then one compressed with the lookup tables.
// Derive both encodings from the frozen local plan. Never take the payload hash from the wallet bytes.
function compact(quote: Quote, tables: Vault["tables"]) {
  const vaultPda = new PublicKey(quote.env.vault);
  const instructions = quote.built.plan.instructions.map(ix => new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
    data: Buffer.from(ix.dataB64, "base64"),
  }));
  const message = new TransactionMessage({ payerKey: vaultPda, instructions, recentBlockhash: PublicKey.default.toBase58() });
  return Uint8Array.from(utils.transactionMessageToMultisigTransactionMessageBytes({
    message, addressLookupTableAccounts: tables, vaultPda,
  }));
}

/** The checked inner message, decoded from the actual proposal. Both the complete payload and
 * the exact-in swap inside it must agree with the vault, amounts, route and slippage reviewed.
 */
export function verifyProposal(quote: Quote, vault: Vault, prepared: PreparedTx) {
  const { input, env, built } = quote;
  const creator = vault.payer.address;
  for (const tables of vault.tables.length ? [[], vault.tables] : [[]]) {
    const message = compact(quote, tables);
    const intent: SignIntent = {
      action: "vault.create", multisig: input.multisig, vaultIndex: input.vaultIndex,
      transactionIndex: env.transactionIndex, payloadHash: sha256Hex(message),
    };
    const result = verifyPrepared(prepared, creator, intent);
    if (!result.ok) continue;
    const inner = result.tx.squads.find(s => s.name === "vault_transaction_create")?.innerMessage;
    if (!inner || result.tx.signers.length !== 1 || result.tx.signers[0] !== creator) throw new Stop(UNSAFE);
    const encoded = encodeVaultMessage(inner);
    if (sha256Hex(encoded) !== intent.payloadHash) throw new Stop(UNSAFE);
    const instructions = decompileStoredMessage(encoded, { encoding: "compact", lookupTables: tables });
    if (quote.site && instructionHash(instructions) !== quote.site.instructionHash) throw new Stop(UNSAFE);
    const sell = { ...input.sell, mint: spl(input.sell) };
    const buy = { ...input.buy, mint: spl(input.buy) };
    const { swap: details, sellNative, buyNative } = verifyVaultSwap({
      instructions, vault: env.vault, policy: parseSwapGate(evidence), compiled: true, quote: built.quote,
      state: vault.state,
      context: {
        assets: new Map<Address, AssetRef>([[sell.mint, sell], [buy.mint, buy]]),
        tokenAccounts: new Map<Address, AssetRef>([[vault.sell.address, sell], [vault.buy.address, buy]]),
      },
    });
    if (sellNative !== (input.sell.mint === "SOL") || buyNative !== (input.buy.mint === "SOL")) throw new Stop(UNSAFE);
    if (!details || details.user !== env.vault || details.sourceAccount !== vault.sell.address ||
        details.destAccount !== vault.buy.address || details.sourceMint !== sell.mint || details.destMint !== buy.mint ||
        details.inAmountRaw !== input.raw || details.slippageBps !== input.slippage ||
        details.quotedOutAmountRaw !== built.quotedOutRaw || details.minBuyAmountRaw !== built.frozenMinOutRaw ||
        details.action.sellAmount !== fromRaw(input.raw, sell.decimals) ||
        details.action.minBuyAmount !== quote.action.minBuyAmount || details.action.route !== quote.action.route) throw new Stop(UNSAFE);
    const action: SwapAction = { ...details.action, sell: input.sell, buy: input.buy };
    return { action, intent, message, checked: result.tx };
  }
  throw new Stop(UNSAFE);
}

async function prepare(rpc: Rpc, quote: Quote, creator: Address) {
  try {
    const built = await createSquadsWriteBuilders(rpc).createProposal({
      multisig: quote.env.multisig, plan: quote.built.plan, creator, alsoApprove: false,
    });
    if (built.length !== 1 || !built[0]) throw new Stop("This route requires multiple signatures. Try a smaller route.");
    return built[0];
  } catch (error) {
    if (error instanceof SigningReadError || error instanceof Stop) throw error;
    throw new Stop("Could not build the proposal. Check the wallet SOL balance for fees and rent.");
  }
}

async function payerCost(rpc: Rpc, prepared: PreparedTx, vault: Vault) {
  const before = vault.payer;
  const result = await rpc.simulate(prepared.txB64, {
    sigVerify: false, replaceRecentBlockhash: true, accounts: [before.address], commitment: "confirmed",
  });
  const after = result.accounts?.[0];
  if (result.err !== null || !after || after.address !== before.address || result.slot < vault.slot ||
      result.slot !== after.slot || after.owner !== before.owner || after.executable || after.dataB64 !== before.dataB64 ||
      BigInt(after.lamports) >= BigInt(before.lamports)) {
    throw new Stop("Could not simulate proposal costs. Check the connected wallet’s SOL balance.");
  }
  return { lamports: (BigInt(before.lamports) - BigInt(after.lamports)).toString(), slot: result.slot };
}

export async function prepareReview(rpc: Rpc, quote: Quote, creator: Address) {
  const vault = await readVault(rpc, quote, creator);
  const prepared = await prepare(rpc, quote, creator);
  const verified = verifyProposal(quote, vault, prepared);
  const [effects, cost] = await Promise.all([simulate(rpc, quote, vault, verified.message), payerCost(rpc, prepared, vault)]);
  const stable = await readVault(rpc, quote, creator, Math.max(effects.slot, cost.slot));
  if (stable.digest !== vault.digest) throw new Stop(CHANGED);
  ensureFresh(quote);
  return { quote, vault, creator, prepared, verified, effects, cost };
}

export type Review = Awaited<ReturnType<typeof prepareReview>>;

/** Pin expiry and the vault on both sides of a wallet prompt. An older bank or a changed
 * payer, vault, mint, lookup table, multisig or proposal address means a new review.
 */
export async function verifyCurrentState(
  rpc: Rpc, review: Review, checkExpiry: BroadcastPairClients["checkBlockhashExpiry"], minSlot: number,
) {
  ensureFresh(review.quote);
  forgetSharedReads();
  const expiry = await checkExpiry(review.prepared.lastValidBlockHeight);
  if (expiry.state !== "valid") throw new Stop("The transaction may have expired. Refresh the quote and review again.");
  const final = await readVault(rpc, review.quote, review.creator, Math.max(minSlot, ...expiry.slots));
  if (final.digest !== review.vault.digest) throw new Stop(CHANGED);
  ensureFresh(review.quote);
  return final.slot;
}

/** Repeat the checks on hold completion, with the final two-RPC read after both simulations.
 * No wallet callback runs on stale state, even if both endpoints agree on a new value.
 */
export async function recheckReview(
  rpc: Rpc, review: Review, client: JupiterSwapClient, checkExpiry: BroadcastPairClients["checkBlockhashExpiry"],
  minSlot = review.effects.slot,
  checkEvidence?: () => Promise<unknown>,
) {
  const { quote, prepared, creator, vault } = review;
  ensureFresh(quote);
  const before = await readVault(rpc, quote, creator, Math.max(minSlot, review.effects.slot));
  if (before.digest !== vault.digest) throw new Stop(CHANGED);
  const verified = verifyProposal(quote, before, prepared);
  if (verified.intent.payloadHash !== review.verified.intent.payloadHash ||
      sha256Hex(verified.checked.bytes) !== sha256Hex(review.verified.checked.bytes)) throw new Stop(CHANGED);
  const [effects, cost] = await Promise.all([
    simulate(rpc, quote, before, verified.message),
    payerCost(rpc, prepared, before),
    checkDrift(quote, client, before.slot),
    checkEvidence?.(),
  ]);
  if (effects.rent !== review.effects.rent || cost.lamports !== review.cost.lamports) throw new Stop(CHANGED);
  // Request a bank strictly newer than the pre-simulation read. Even an identical request
  // still in flight on a shared transport cannot satisfy this final check from the old bank.
  const slot = await verifyCurrentState(rpc, review, checkExpiry, Math.max(before.slot + 1, effects.slot, cost.slot));
  if (sha256Hex(base64ToBytes(prepared.txB64)) !== sha256Hex(verified.checked.bytes)) throw new Stop(UNSAFE);
  return { bytes: verified.checked.bytes, slot };
}
