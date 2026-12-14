import { read } from "../send/receipt.ts";
import type { Recovery, Submission } from "../send/receipt.ts";
import type { Address, Rpc } from "@opensquadron/contracts";
import { VersionedTransaction } from "@solana/web3.js";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { verifySignedTransaction } from "../sign/intent.ts";
import { CHANGED, ensureFresh, quoteClient, Stop } from "./quote.ts";
import { checkSwapPolicy } from "./policy.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import type { Settings } from "../../app/settings.ts";
import { recheckReview } from "./proposal.ts";
import type { Review } from "./proposal.ts";

export interface Device {
  settings: Settings;
  rpc: Rpc;
  broadcast: BroadcastPairClients;
}

export type Pending = Submission;

export const pendingKey = (multisig: Address, creator: Address) => `opensquadron.swap.pending.v1.${multisig}.${creator}`;
/** Only public status information survives a reload. Never store signed bytes. */
export function swapReceipt(key: string): Recovery {
  try { return read(localStorage, key); }
  catch { return { kind: "unavailable" }; }
}

export function receiptIssue(state: Recovery): string {
  if (state.kind === "invalid") return "This device has an unreadable swap receipt. Check active and past proposals and wallet activity before proposing again.";
  if (state.kind === "unavailable") return "Allow site storage and read the receipt again. Check for an earlier proposal before swapping.";
  return "";
}

function requireEmpty(key: string) {
  const state = swapReceipt(key);
  if (state.kind !== "empty") throw new Stop(receiptIssue(state) || "Check the pending swap before starting another.");
}

function matches(key: string, pending: Pending) {
  const state = swapReceipt(key);
  return state.kind === "pending" && state.receipt.signature === pending.signature &&
    state.receipt.index === pending.index && state.receipt.lastValidBlockHeight === pending.lastValidBlockHeight;
}

function remember(key: string, pending: Pending) {
  requireEmpty(key);
  try {
    localStorage.setItem(key, JSON.stringify(pending));
    if (matches(key, pending)) return;
  } catch { /* A blocked or dropped write must not lead to an untracked submission. */ }
  throw new Stop("Couldn’t save the swap receipt. Nothing was sent. Check site storage and try again.");
}

export async function settle(device: Device, key: string, pending: Pending, signal?: AbortSignal) {
  const run = () => resolveReceipt(device, key, pending, undefined, signal);
  if (!globalThis.navigator?.locks) return run();
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Stop("Another tab is already checking this swap. Try again shortly.");
    return run();
  });
}

async function resolveReceipt(device: Device, key: string, pending: Pending, signed?: Uint8Array, signal?: AbortSignal) {
  if (signal?.aborted) return;
  if (device.settings.network !== "mainnet-beta") throw new Stop("Return to Mainnet to check this swap.");
  if (!matches(key, pending)) throw new Stop("This receipt changed. Review the latest swap status.");
  if (!signed) {
    await verifySigningNetwork(device.settings);
    if (signal?.aborted) return;
    if (!matches(key, pending)) throw new Stop("This receipt changed. Review the latest swap status.");
  }
  const result = await broadcastTransaction({
    rpc: device.rpc, ...device.broadcast, signed: signed ?? "", signature: pending.signature,
    lastValidBlockHeight: pending.lastValidBlockHeight, resumeOnly: !signed,
    ...(signal ? { signal } : {}),
  });
  if (signal?.aborted || result.state === "cancelled" || result.state === "undecided" ||
      ("signature" in result && result.signature !== pending.signature)) return;
  // Providers can change networks even when the saved URL stays the same.
  await verifySigningNetwork(device.settings);
  if (signal?.aborted) return;
  if (!matches(key, pending)) throw new Stop("This receipt changed. Review the latest swap status.");
  try { localStorage.removeItem(key); }
  catch { /* A surviving receipt can only trigger another status check. */ }
  if (result.state === "confirmed") return pending.index;
  if (result.state === "failed") throw new Stop("The proposal failed on chain. Refresh and review again.");
  if (result.state === "expired") throw new Stop("The proposal expired without confirmation. Refresh and review again.");
  throw new Stop("The proposal was refused before submission. Refresh and review again.");
}

export async function submit(options: {
  device: Device;
  review: Review;
  policy: string | null;
  sign: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  current: () => boolean;
  onWallet: () => void;
  onPending: (pending: Pending) => void;
  signal?: AbortSignal;
}) {
  const { device, review, sign, current, signal } = options;
  const { quote, creator, prepared } = review;
  const key = pendingKey(quote.input.multisig, creator);
  const guard = () => {
    ensureFresh(quote);
    if (!current() || device.settings.network !== "mainnet-beta") throw new Stop(CHANGED);
    requireEmpty(key);
  };
  const run = async () => {
    guard();
    const policy = () => checkSwapPolicy(device.settings, quote, options.policy);
    const { bytes, slot } = await recheckReview(device.rpc, review, quoteClient(), device.broadcast.checkBlockhashExpiry,
      review.effects.slot, policy);
    guard();
    options.onWallet();
    guard();
    let signed: Uint8Array;
    try {
      const tx = bindTransactionGuard(VersionedTransaction.deserialize(bytes.slice()), () => { guard(); return true; });
      signed = (await sign(tx)).serialize();
    } catch (err) {
      if (err instanceof SigningNetworkError) throw err;
      throw new Stop("The wallet did not sign. Close this review to try again.");
    }
    guard();
    const result = verifySignedTransaction(bytes, signed, creator);
    if (!result.ok) throw new Stop("The wallet returned an invalid signature or changed the proposal. Nothing was sent.");
    // SigningBoundary verifies the pair immediately before invoking the wallet. A
    // slow wallet must not bypass expiry, quote, cost, simulation or network checks.
    await recheckReview(device.rpc, review, quoteClient(), device.broadcast.checkBlockhashExpiry, slot,
      () => Promise.all([policy(), verifySigningNetwork(device.settings)]));
    guard();
    const pending = { signature: result.signature, lastValidBlockHeight: prepared.lastValidBlockHeight, index: quote.env.transactionIndex };
    remember(key, pending);
    options.onPending(pending);
    return resolveReceipt(device, key, pending, signed, signal);
  };
  if (!navigator.locks) return run();
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Stop("This proposal is open in another tab. Check its status there.");
    return run();
  });
}
