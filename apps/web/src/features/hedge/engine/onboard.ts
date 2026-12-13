/** Phoenix accepts a two-signer v0 registration. Only the payer signs here. The API may
 * fill the pinned onboarder's slot. No vault permissions are granted to that API. */
import "../../../data/live/runtime.ts";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SigSchema, type Address, type Rpc } from "@opensquadron/contracts";
import { forgetSharedReads } from "@opensquadron/solana";
import {
  buildOnboardingSubmitRequest, createPhoenixOnboarding, decodeTrader, phoenixTraderAddress, submitOnboarding,
  type OnboardingFetchFn,
} from "@opensquadron/venue-phoenix";
import { broadcastTransaction, bytesToBase64, type BroadcastPairClients } from "../../../data/live/broadcast.ts";
import { bytes, verified, verifiedRpc } from "../../../data/live/verified.ts";
import { encodeBase58, sameMessage, verifyEd25519 } from "../../sign/intent.ts";
import { authority, CHANGED, ensureActive, REFUSED } from "./guard.ts";
import { verifyOutcome, verifyPerpNetwork, type ReceiptSession } from "./receipt.ts";

export interface Registration {
  signature: string;
  lastValidBlockHeight: number;
}

interface Checks extends ReceiptSession {
  rpc: Rpc;
  vault: Address;
  broadcast?: BroadcastPairClients;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
}

export interface RegisterInput extends Checks {
  multisig: Address;
  feePayer: Address;
  /** The member reviewed either registration with rent or a capability-only update. */
  expected?: "missing" | "restricted";
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  fetch?: OnboardingFetchFn;
  /** Fired just before the HTTP submit, including when its reply gets lost. */
  onSubmitted?: (receipt: Registration) => void;
}

export class RegistrationPending extends Error {
  constructor() { super("The registration is still unconfirmed. Check its status before signing again."); }
}
export class RegistrationFailed extends Error {
  constructor() { super("The registration failed or expired. Review a new registration."); }
}

/** Distinguish a missing account from a read failure and a registered trader without the
 * required permissions. Only a verified, finalized trader owned by vault zero is ready. */
export async function registrationState(rpc: Rpc, vault: Address) {
  forgetSharedReads();
  const address = phoenixTraderAddress(vault, 0, 0);
  const result = await verified(rpc, [address], { commitment: "finalized" });
  const account = result.accounts[0];
  if (!account) return "missing" as const;
  const trader = decodeTrader(account);
  if (account.executable || trader.key !== address || trader.authority !== vault || trader.positionAuthority !== vault) throw new Error(CHANGED);
  const source = { ...rpc, getAccount: async (key: string) => key === address ? account : null };
  const ready = await createPhoenixOnboarding().confirm({ rpc: source, now: Date.now() }, vault);
  return ready ? "ready" as const : "restricted" as const;
}

export async function confirmPhoenixRegistration(input: Checks & Registration): Promise<Registration> {
  const { signature, lastValidBlockHeight, rpc, broadcast, signal, current } = input;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const until = now() + (input.waitMs ?? 90_000);
  const poll = input.pollMs ?? 2_000;
  await verifyPerpNetwork(input);
  const status = await broadcastTransaction({
    signed: "", signature: SigSchema.parse(signature), resumeOnly: true, lastValidBlockHeight, rpc,
    ...broadcast, ...(signal ? { signal } : {}), now, sleep, pollIntervalMs: poll, confirmTimeoutMs: input.waitMs ?? 90_000,
  });
  await verifyOutcome(input, status, signature, true);
  if (status.state === "failed" || status.state === "expired") throw new RegistrationFailed();
  if (status.state !== "confirmed") throw new RegistrationPending();
  for (;;) {
    ensureActive(signal, current);
    if (await registrationState(rpc, input.vault) === "ready") {
      await verifyPerpNetwork(input);
      return { signature, lastValidBlockHeight };
    }
    if (now() >= until) throw new RegistrationPending();
    await sleep(poll);
  }
}

export async function registerPhoenixVault(input: RegisterInput): Promise<Registration> {
  const { rpc, vault, multisig, feePayer, signal, current, broadcast } = input;
  const active = () => ensureActive(signal, current);
  active();
  let state = await authority(rpc, multisig, 0);
  if (state.vault !== vault || !state.members.includes(feePayer)) throw new Error(CHANGED);
  const initial = await registrationState(rpc, vault);
  if (initial === "ready") throw new Error("This vault is already registered.");
  if (input.expected && initial !== input.expected) throw new Error(CHANGED);
  const fetchFn: OnboardingFetchFn = (url, init) => {
    active();
    return (input.fetch ?? fetch)(url, { ...init, redirect: "error" });
  };
  let lastValidBlockHeight = 0;
  const source = verifiedRpc(rpc, signal ?? new AbortController().signal);
  source.getLatestBlockhash = async options => {
    const result = await rpc.getLatestBlockhash(options);
    lastValidBlockHeight = result.lastValidBlockHeight;
    return result;
  };
  const { txB64 } = await createPhoenixOnboarding({ fetch: fetchFn }).build(
    { rpc: source, now: (input.now ?? Date.now)() }, vault, feePayer);
  const unsigned = bytes(txB64);
  const original = VersionedTransaction.deserialize(unsigned.slice());
  if (original.message.compiledInstructions.length !== (initial === "missing" ? 2 : 1)) throw new Error(CHANGED);
  async function check() {
    active();
    if (await registrationState(rpc, vault) !== initial) throw new Error(CHANGED);
    const expiry = await broadcast?.checkBlockhashExpiry(lastValidBlockHeight);
    if (expiry && expiry.state !== "valid") throw new Error(CHANGED);
    state = await authority(rpc, multisig, 0, state, expiry ? Math.max(...expiry.slots) : 0);
    active();
  }
  await check();
  const signed = Uint8Array.from((await input.signTransaction(VersionedTransaction.deserialize(unsigned.slice()))).serialize());
  active();
  const tx = VersionedTransaction.deserialize(signed);
  if (!sameMessage(unsigned, signed) || tx.signatures.length !== 2 || tx.signatures[1]!.some(Boolean) ||
      !verifyEd25519(tx.signatures[0]!, original.message.serialize(), new PublicKey(feePayer).toBytes())) throw new Error(REFUSED);
  const request = buildOnboardingSubmitRequest({ signedTxB64: bytesToBase64(signed), vault, feePayer });
  const receipt = { signature: encodeBase58(tx.signatures[0]!), lastValidBlockHeight };
  await submitOnboarding(request, async (url, init) => {
    await check();
    await verifyPerpNetwork(input);
    input.onSubmitted?.(receipt);
    return fetchFn(url, init);
  });
  return confirmPhoenixRegistration({ ...input, ...receipt });
}

export async function setUpPhoenixVault(input: RegisterInput & { submitted?: Registration | null }): Promise<Registration> {
  return input.submitted ? confirmPhoenixRegistration({ ...input, ...input.submitted }) : registerPhoenixVault(input);
}
