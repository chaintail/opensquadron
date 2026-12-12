import { SigSchema, U64Schema } from "@opensquadron/contracts";
import type { Address, Rpc } from "@opensquadron/contracts";
import { VersionedTransaction } from "@solana/web3.js";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { verifySignedTransaction } from "../sign/intent.ts";
import { CHANGED, ensureFresh, quoteClient, Stop } from "./quote.ts";
import { checkSwapPolicy } from "./policy.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import type { Settings } from "../../app/settings.ts";
import { recheckReview } from "./proposal.ts";
import type { Review } from "./proposal.ts";

export interface Device {
  settings: Settings;
  rpc: Rpc;
  broadcast: BroadcastPairClients;
}

export interface Pending {
  signature: string;
  lastValidBlockHeight: number;
  index: string;
}

export const pendingKey = (multisig: Address, creator: Address) => `opensquadron.swap.pending.v1.${multisig}.${creator}`;
const memory = new Map<string, Pending>();

/** Persist a receipt only. A resumed status check can never submit or sign. */
export function pendingFor(key: string): Pending | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return memory.get(key) ?? null;
    const record = JSON.parse(raw);
    if (SigSchema.safeParse(record.signature).success && U64Schema.safeParse(record.index).success &&
        Number.isSafeInteger(record.lastValidBlockHeight) && record.lastValidBlockHeight > 0) return record;
  } catch { /* Memory still protects the current page. */ }
  return memory.get(key) ?? null;
}

function remember(key: string, pending: Pending) {
  memory.set(key, pending);
  try { localStorage.setItem(key, JSON.stringify(pending)); }
  catch { /* Memory still protects the current page. */ }
}

export async function settle(device: Device, key: string, pending: Pending, signed?: Uint8Array) {
  const result = await broadcastTransaction({
    rpc: device.rpc, ...device.broadcast, signed: signed ?? "", signature: pending.signature,
    lastValidBlockHeight: pending.lastValidBlockHeight, resumeOnly: !signed,
  });
  if (result.state === "cancelled" || result.state === "undecided" ||
      ("signature" in result && result.signature !== pending.signature)) return;
  if (memory.get(key)?.signature === pending.signature) memory.delete(key);
  try {
    if (pendingFor(key)?.signature === pending.signature) localStorage.removeItem(key);
  } catch { /* A surviving receipt can only trigger another status check. */ }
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
}) {
  const { device, review, sign, current } = options;
  const { quote, creator, prepared } = review;
  const key = pendingKey(quote.input.multisig, creator);
  const guard = () => {
    ensureFresh(quote);
    if (!current() || pendingFor(key)) throw new Stop(CHANGED);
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
    } catch {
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
    return settle(device, key, pending, signed);
  };
  if (!navigator.locks) return run();
  return navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Stop("This proposal is open in another tab. Check its status there.");
    return run();
  });
}
