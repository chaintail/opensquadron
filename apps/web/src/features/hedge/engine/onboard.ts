/**
 * Registers vault 0 as a Phoenix trader. Loaded when a member opens the setup sheet.
 *
 * 1. Phoenix's API returns the two registration instructions; the package checks them
 *    (`verifyRegisterInstructions`) and compiles a v0 transaction with the member's wallet as fee payer.
 * 2. The wallet signs. Its answer must carry the same message and the fee payer's signature.
 * 3. Phoenix adds its onboarder signature and sends the transaction (`send-register-ixs`).
 * 4. The trader account is read at finalized commitment until it belongs to the vault with trading
 *    capabilities. No vault funds move; the wallet pays the account rent.
 *
 * When step 4 passes its deadline the registration is still out there: `RegistrationPending` carries its
 * signature, and `confirmPhoenixRegistration` checks that same registration again instead of asking
 * the wallet for a new one.
 */
import "../../../data/live/runtime.ts";
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, Rpc } from "@opensquadron/contracts";
import { buildOnboardingSubmitRequest, createPhoenixOnboarding, submitOnboarding } from "@opensquadron/venue-phoenix";
import type { OnboardingFetchFn } from "@opensquadron/venue-phoenix";
import { bytesToBase64 } from "../../../data/live/broadcast.ts";
import { payerSigned, sameMessage } from "../../sign/intent.ts";

export const ONBOARD_POLL_MS = 2_000;
export const ONBOARD_WAIT_MS = 90_000;

export interface RegisterInput {
  rpc: Rpc;
  vault: Address;
  /** The connected member wallet: pays the fee and the trader account rent. */
  feePayer: Address;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  fetch?: OnboardingFetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
  /** Called after Phoenix accepted the transaction, while the trader account finalizes. */
  onSubmitted?: (signature: string) => void;
}

export interface ConfirmInput {
  rpc: Rpc;
  vault: Address;
  /** The registration Phoenix accepted. */
  signature: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
}

const PENDING_MESSAGE = "Phoenix accepted the registration, but the trader account has not finalized yet. Check again in a minute.";

/** The registration was accepted but the trader account did not finalize before the deadline. */
export class RegistrationPending extends Error {
  readonly signature: string;
  constructor(signature: string) {
    super(PENDING_MESSAGE);
    this.name = "RegistrationPending";
    this.signature = signature;
  }
}

/** The chain reports the submitted registration failed: a new registration is needed. */
export class RegistrationFailed extends Error {
  constructor(reason: string) {
    super(`The Phoenix registration failed on chain: ${reason}`);
    this.name = "RegistrationFailed";
  }
}

/**
 * Waits for the trader account of an already submitted registration. Resolves when it finalizes;
 * throws `RegistrationPending` at the deadline, or a plain error when the chain reports the
 * registration failed (`RegistrationFailed`: then a new registration is needed).
 */
export async function confirmPhoenixRegistration(input: ConfirmInput): Promise<{ signature: string }> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const onboarding = createPhoenixOnboarding({});
  const until = now() + (input.waitMs ?? ONBOARD_WAIT_MS);
  for (let first = true; ; first = false) {
    if (await onboarding.confirm({ rpc: input.rpc, now: now() }, input.vault)) return { signature: input.signature };
    if (first) {
      const [status] = await input.rpc.getSignatureStatuses([input.signature]).catch(() => [null]);
      if (status?.err) throw new RegistrationFailed(status.err);
    }
    if (now() >= until) throw new RegistrationPending(input.signature);
    await sleep(input.pollMs ?? ONBOARD_POLL_MS);
  }
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function registerPhoenixVault(input: RegisterInput): Promise<{ signature: string }> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const onboarding = createPhoenixOnboarding(input.fetch ? { fetch: input.fetch } : {});
  const ctx = { rpc: input.rpc, now: now() };
  const { txB64 } = await onboarding.build(ctx, input.vault, input.feePayer);
  const unsigned = fromBase64(txB64);
  const signed = (await input.signTransaction(VersionedTransaction.deserialize(unsigned))).serialize();
  if (!sameMessage(unsigned, signed) || !payerSigned(signed)) throw new Error("The wallet changed the transaction message.");
  const request = buildOnboardingSubmitRequest({ signedTxB64: bytesToBase64(signed), vault: input.vault, feePayer: input.feePayer });
  const fetchFn: OnboardingFetchFn = input.fetch ?? ((url, init) => fetch(url, init));
  const receipt = await submitOnboarding(request, fetchFn);
  input.onSubmitted?.(receipt.signature);
  return confirmPhoenixRegistration({
    rpc: input.rpc, vault: input.vault, signature: receipt.signature, now, sleep,
    ...(input.pollMs !== undefined ? { pollMs: input.pollMs } : {}),
    ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
  });
}

export interface SetupInput extends RegisterInput {
  /** The registration Phoenix already accepted for this vault in an earlier attempt, if any. */
  submitted?: string | null;
  /** Reads the venue status again; true when it reports the vault onboarded. */
  onboarded?: () => Promise<boolean>;
}

/**
 * The setup sheet's start and "Try again". A registration already submitted is checked again (status,
 * then the trader account) and never replaced by a new one; only with none submitted does the wallet
 * sign a new registration. On any failure the status is read again, and an onboarded vault is success.
 */
export async function setUpPhoenixVault(input: SetupInput): Promise<{ signature: string | null }> {
  const onboarded = async () => (input.onboarded ? input.onboarded().catch(() => false) : false);
  try {
    if (input.submitted) {
      if (await onboarded()) return { signature: input.submitted };
      return await confirmPhoenixRegistration({
        rpc: input.rpc, vault: input.vault, signature: input.submitted,
        ...(input.now ? { now: input.now } : {}), ...(input.sleep ? { sleep: input.sleep } : {}),
        ...(input.pollMs !== undefined ? { pollMs: input.pollMs } : {}), ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
      });
    }
    return await registerPhoenixVault(input);
  } catch (e) {
    if (await onboarded()) return { signature: e instanceof RegistrationPending ? e.signature : input.submitted ?? null };
    throw e;
  }
}
