/** An immediate return is one human proposal. A separate, unsigned vault simulation
 * predicts the token delta. A proposal signature says nothing about settlement. */
import "./nodeGlobals.ts";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, BuildEnv, PreparedTx, Rpc, SignIntent, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { sha256Hex, transactionPda, verifyPrepared } from "@opensquadron/txcheck";
import {
  buildPhoenixReturn, checkPhoenixReturnSimulation, ixToWeb3Instruction, type PhoenixReturn,
} from "@opensquadron/venue-phoenix";
import type { createVenueRegistry } from "@opensquadron/venues";
import { endpointPair } from "../../app/settings.ts";
import { broadcastTransaction, bytesToBase64, type BroadcastPairClients } from "../../data/live/broadcast.ts";
import { readHistory } from "../../data/live/proposalHistory.ts";
import { verifiedAddressLimit } from "../../data/live/verified.ts";
import { compileVaultMessage } from "../hedge/engine/build.ts";
import { authority, CHANGED, ensureActive, MISMATCH, proposalIntent, releaseProposal, requireProposer, type Authority } from "../hedge/engine/guard.ts";
import { verifyOutcome, verifyPerpNetwork, type Receipt, type ReceiptSession, type ReceiptSource } from "../hedge/engine/receipt.ts";
import type { ClosePortDeps } from "./close.ts";
import { checkReturnMessage, priorPhoenixProposal } from "./marginChecks.ts";
import { positiveMargin, ReturnBlocked } from "./marginStatus.ts";
import { closePathOpen } from "./model.ts";
import { verifiedContext } from "./verifiedClose.ts";

const LIFETIME = 60_000;
export interface ReturnSession extends ReceiptSession {
  creator: Address;
  current: () => boolean;
  signal: AbortSignal;
  source: ReceiptSource;
  venues: Pick<ReturnType<typeof createVenueRegistry>, "status">;
  now?: () => number;
}

export interface ReturnReview {
  readonly exit: PhoenixReturn;
  readonly index: string;
  readonly creator: Address;
  readonly vaultIndex: number;
  readonly timeLockSec: number;
  readonly walletLamports: string;
  readonly vaultRent: string;
  readonly expiresAt: number;
}

interface Checked {
  state: Authority;
  prepared: PreparedTx;
  intent: SignIntent;
  hash: string;
  height: number;
}
const reviews = new WeakMap<ReturnReview, Checked>();

function clients(session: ReturnSession) {
  const pair = session.source.broadcastPair?.();
  const settings = endpointPair(session.settings);
  if (!pair || !settings.ok || pair.endpoints.some((rpc, i) =>
    new URL(rpc.endpoint).href !== new URL(settings.pair[i]!).href)) throw new Error(MISMATCH);
  return { rpc: session.source.rpc(), pair };
}

function checkEndpoints(state: Authority, pair: BroadcastPairClients) {
  if (pair.endpoints.some((r, i) => new URL(r.endpoint).href !== new URL(state.endpoints[i]!).href)) throw new Error(MISMATCH);
}

async function inspect(session: ReturnSession, state: Authority, rpc: Rpc, pair: BroadcastPairClients) {
  checkEndpoints(state, pair);
  requireProposer(state, session.creator);
  const ctx = verifiedContext(rpc, state, (session.now ?? Date.now)(), session.signal);
  const { multisig, vaultIndex, vault, index, timeLockSec } = state;
  const env: BuildEnv = { multisig, vaultIndex, vault, transactionIndex: index,
    transactionPda: transactionPda(multisig, BigInt(index)), timeLockSec, ephemeralSigners: [] };
  const status = await session.venues.status(ctx, "phoenix", vault);
  if (!closePathOpen(status, "phoenix")) throw new ReturnBlocked(
    status.ok && !status.onboarded ? "Check this vault’s Phoenix access in the hedge planner." :
      "Phoenix returns are unavailable. Refresh the market and check both connections before retrying.");
  const exit = await buildPhoenixReturn(ctx, env, state.slot);
  const open = await readHistory({ multisig, rpc: ctx.rpc, context: { signal: session.signal },
    maxKeys: verifiedAddressLimit(rpc), listingPair: () => pair.endpoints }, "decisions");
  const prior = priorPhoenixProposal(open, vaultIndex, vault);
  if (prior) throw new ReturnBlocked(`Check Phoenix proposal #${prior.index} before proposing another change to this trader.`, prior.index);
  ensureActive(session.signal, session.current);
  return exit;
}

function checkCreation(prepared: PreparedTx, creator: Address, intent: SignIntent, exit: PhoenixReturn, vaultIndex: number) {
  const result = verifyPrepared(prepared, creator, intent);
  if (!result.ok || prepared.purpose !== "proposal.create" ||
      prepared.squadsInstructions.join(",") !== "vault_transaction_create,proposal_create") throw new Error(CHANGED);
  const create = result.tx.squads.find(s => s.name === "vault_transaction_create");
  if (create?.decoded.name !== "vault_transaction_create") throw new Error(CHANGED);
  checkReturnMessage(create.decoded.args.transactionMessage, exit, vaultIndex);
  return sha256Hex(result.tx.bytes);
}

/** Neither simulation carries signatures. For the vault leg the wallet is only
 * the simulated fee payer. The vault PDA cannot sign a standalone transaction.
 * Require both RPCs to show the same cost and full redemption, with no delegate. */
async function simulate(session: ReturnSession, exit: PhoenixReturn, state: Authority, rpc: Rpc,
  pair: BroadcastPairClients, prepared: PreparedTx) {
  const creator = session.creator;
  const ctx = verifiedContext(rpc, state, (session.now ?? Date.now)(), session.signal);
  const payer = await ctx.rpc.getAccount(creator, { minContextSlot: exit.slot });
  const owner = SystemProgram.programId.toBase58();
  if (!payer || payer.owner !== owner || payer.executable || payer.dataB64) {
    throw new ReturnBlocked("Check the proposing wallet’s SOL account and refresh.");
  }
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: new PublicKey(creator), recentBlockhash: PublicKey.default.toBase58(),
    instructions: exit.plan.instructions.map(ix => ixToWeb3Instruction(ix)),
  }).compileToV0Message());
  const unsigned = bytesToBase64(tx.serialize());
  const results = await Promise.all(pair.endpoints.map(async client => {
    const vault = await client.simulate(unsigned, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
      accounts: [exit.trader, exit.usdcAta, exit.phoenixAta] });
    const vaultRent = checkPhoenixReturnSimulation(exit, vault);
    ensureActive(session.signal, session.current);
    const creation = await client.simulate(prepared.txB64, {
      sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed", accounts: [creator],
    });
    const post = creation.accounts?.[0];
    if (creation.err !== null || !Number.isSafeInteger(creation.slot) || creation.slot < payer.slot ||
        creation.accounts?.length !== 1 || !post || post.slot !== creation.slot || post.address !== creator ||
        post.owner !== owner || post.executable || post.dataB64 || BigInt(post.lamports) >= BigInt(payer.lamports)) {
      throw new ReturnBlocked("Couldn’t verify proposal rent and fees. Check the wallet’s SOL balance and refresh.");
    }
    return { walletLamports: (BigInt(payer.lamports) - BigInt(post.lamports)).toString(), vaultRent };
  }));
  if (results.length !== 2 || results[0]!.walletLamports !== results[1]!.walletLamports ||
      results[0]!.vaultRent !== results[1]!.vaultRent) throw new Error(MISMATCH);
  return results[0]!;
}

export async function prepareReturn(session: ReturnSession, snapshot: SquadronSnapshot, row: ValuedBalance): Promise<ReturnReview> {
  const now = session.now ?? Date.now;
  const started = now();
  if (!positiveMargin(row, started) || snapshot.vaults.find(v => v.index === row.vaultIndex)?.address !== row.owner ||
      !snapshot.members.some(m => m.initiate && m.key === session.creator)) throw new Error(CHANGED);
  await verifyPerpNetwork(session);
  const { rpc, pair } = clients(session);
  const state = await authority(rpc, snapshot.multisig, row.vaultIndex, undefined, Math.max(snapshot.slot, row.price!.slot!));
  if (state.vault !== row.owner || state.index !== (BigInt(snapshot.transactionIndex) + 1n).toString()) throw new Error(CHANGED);
  const exit = await inspect(session, state, rpc, pair);
  if (exit.amount !== row.amount) throw new ReturnBlocked("Phoenix margin changed. Refresh positions and check again.");
  const intent = proposalIntent(state, compileVaultMessage(exit.plan, state.vault));
  const txs = await createSquadsWriteBuilders(rpc).createProposal({
    multisig: state.multisig, creator: session.creator, plan: exit.plan, alsoApprove: false,
  });
  const prepared = txs[0];
  if (txs.length !== 1 || !prepared) throw new ReturnBlocked("This return does not fit in a single proposal transaction.");
  const hash = checkCreation(prepared, session.creator, intent, exit, state.vaultIndex);
  const costs = await simulate(session, exit, state, rpc, pair, prepared);
  const height = prepared.lastValidBlockHeight;
  const expiry = await pair.checkBlockhashExpiry(height);
  if (expiry.state !== "valid") throw new ReturnBlocked("Couldn’t confirm the proposal lifetime. Check both connections and retry.");
  const latest = await authority(rpc, state.multisig, state.vaultIndex, state, Math.max(exit.slot, ...expiry.slots));
  const expiresAt = started + LIFETIME;
  if (now() < started || now() >= expiresAt) throw new ReturnBlocked("The review expired. Refresh and try again.");
  ensureActive(session.signal, session.current);
  const review = Object.freeze({ exit, index: state.index, creator: session.creator,
    vaultIndex: state.vaultIndex, timeLockSec: state.timeLockSec, ...costs, expiresAt });
  reviews.set(review, { state: latest, intent, prepared, hash, height });
  return review;
}

export async function submitReturn(session: ReturnSession, review: ReturnReview,
  sign: NonNullable<ClosePortDeps["signTransaction"]>, save: (entry: Receipt) => void) {
  const proof = reviews.get(review);
  if (!proof || review.creator !== session.creator) throw new Error(CHANGED);
  reviews.delete(review); // A hold has exactly one attempt, including a cancelled prompt.
  const { state, intent, prepared, hash, height } = proof;
  const { rpc, pair } = clients(session);
  const now = session.now ?? Date.now;
  const current = () => session.current() && now() >= review.expiresAt - LIFETIME && now() < review.expiresAt;
  const verifyPlan = async () => {
    await verifyPerpNetwork({ ...session, current });
    const latest = await authority(rpc, state.multisig, state.vaultIndex, state);
    const updated = await inspect(session, latest, rpc, pair);
    if (updated.amount !== review.exit.amount || updated.vaultUsdc !== review.exit.vaultUsdc ||
        updated.withdrawalFee !== review.exit.withdrawalFee || updated.enqueuingFee !== review.exit.enqueuingFee ||
        checkCreation(prepared, session.creator, intent, updated, latest.vaultIndex) !== hash) throw new Error(CHANGED);
    const costs = await simulate(session, updated, latest, rpc, pair, prepared);
    if (costs.walletLamports !== review.walletLamports || costs.vaultRent !== review.vaultRent) throw new Error(CHANGED);
  };
  const { signed, signature } = await releaseProposal({ rpc, read: state, creator: session.creator, prepared, intent,
    sign, current, signal: session.signal, broadcast: pair, reviewedWireHash: hash, reviewedHeight: height, verifyPlan });
  await verifyPerpNetwork({ ...session, current });
  save({ signature, lastValidBlockHeight: height, index: state.index, step: "return", venue: "phoenix" });
  ensureActive(session.signal, current);
  const result = await broadcastTransaction({ rpc, ...pair, signed, signature, lastValidBlockHeight: height,
    signal: session.signal, skipPreflightOnResend: false });
  await verifyOutcome(session, result, signature, false);
  return result.state;
}
