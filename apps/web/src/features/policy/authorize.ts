import type { SquadronSnapshot } from "@opensquadron/contracts";
import type { PolicyBody } from "@opensquadron/contracts/agentic";
import { checkPolicy, canonicalJson, preparePolicy } from "@opensquadron/policy";
import { SolanaRpc } from "@opensquadron/solana";
import { squadronSnapshot } from "@opensquadron/squads";
import { sha256Hex } from "@opensquadron/txcheck";
import { requestVerifiedSignature, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { endpointPair } from "../../app/settings.ts";
import type { Settings } from "../../app/settings.ts";
import type { MemberFetch } from "../connect/memberSession.ts";
import { rememberActive } from "./active.ts";
import { PolicyProblem } from "./client.ts";
import type { PolicyHost } from "./client.ts";
import { bodyOf, signedPolicy } from "./model.ts";
import { checkCounts, parsePolicy, readState, requireValid, voter } from "./protocol.ts";
import type { Approval, PolicyState } from "./protocol.ts";

export type PolicyIntent = { kind: "create" | "cosign"; body: PolicyBody; state: PolicyState; snapshot: SquadronSnapshot };
export type PolicyResult = { state: PolicyState; active: boolean; version: number };
export interface Grant {
  wallet: string;
  expiresAt: number;
  fetcher: MemberFetch;
}

const CHANGED = "The policy or membership changed. Refresh and review the current rules.";
const INTERRUPTED = "Your wallet, sign-in or connection changed. Sign in and review again.";
const UNCONFIRMED = "The server didn’t confirm the result. Refresh before signing again.";

export function membership(snapshot: SquadronSnapshot): string {
  const { multisig, createKey, configAuthority, threshold, timeLockSec, staleTransactionIndex } = snapshot;
  const members = snapshot.members.map(({ key, kind, vote, initiate, execute }) => ({ key, kind, vote, initiate, execute }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return canonicalJson({ multisig, createKey, threshold, timeLockSec, configAuthority, staleTransactionIndex, members });
}

export function reviewBinding({ active, pending, agent }: PolicyState): string {
  return canonicalJson({ active, pending, agent: agent?.key ?? null, approval: agent?.approval ?? null });
}

export function canReview(state: PolicyState, signer: string, now: number): boolean {
  const { approval } = state.agent ?? {};
  if (approval?.state === "unverified" || approval?.state === "invalid") return false;
  const p = state.pending?.approval;
  return !p || (p.state === "waitingForSignatures" && p.storedAt <= now && p.expiresAt > now && !p.signers.includes(signer));
}

/** Only this request uses the signing RPC pair. The public portfolio cache is never evidence of voting permission. */
export async function readMembership(settings: Settings, previous: SquadronSnapshot, signal: AbortSignal): Promise<SquadronSnapshot> {
  const endpoints = endpointPair(settings);
  if (!endpoints.ok) throw new SigningNetworkError("providers", settings.network);
  const { multisig, slot } = previous;
  const rpc = new SolanaRpc([...endpoints.pair]);
  const { accounts, read } = await rpc.readVerified([multisig], { commitment: "confirmed", minContextSlot: slot, signal });
  const receipt = read.accounts[0], info = accounts[0];
  requireValid(read.match && read.endpoints.length === 2 && endpoints.pair.every(e => read.endpoints.some(r => new URL(r).href === new URL(e).href)) &&
    accounts.length === 1 && read.accounts.length === 1 && info && receipt && receipt.address === multisig &&
    info.address === multisig && info.slot === receipt.slot && receipt.slot >= slot,
    "The two RPC providers couldn’t confirm this squadron. Refresh before signing.");
  const bytes = Uint8Array.from(atob(info.dataB64), (ch) => ch.charCodeAt(0));
  const tagged = new Uint8Array(bytes.length + 1);
  tagged[0] = 1;
  tagged.set(bytes, 1);
  requireValid(sha256Hex(tagged) === receipt.dataHash, CHANGED);
  const agents = previous.members.filter((m) => m.kind === "agent").map((m) => m.key);
  const snapshot = squadronSnapshot(info, [], [], agents);
  requireValid(membership(previous) === membership(snapshot), CHANGED);
  return snapshot;
}

interface Submit {
  intent: PolicyIntent;
  grant: Grant;
  settings: Settings;
  host: PolicyHost;
  expectedHash: string;
  current(): boolean;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
  signal: AbortSignal;
}

export async function submitPolicy({ intent, grant, settings, host, expectedHash, current, sign, signal }: Submit): Promise<PolicyResult> {
  const { body, kind, snapshot, state } = intent;
  const { multisig } = snapshot;
  const signer = grant.wallet;
  const original = reviewBinding(state);
  const prepared = await preparePolicy(multisig, body);
  const check = () => {
    requireValid(!signal.aborted && current() && Date.now() < grant.expiresAt, INTERRUPTED);
    rememberActive(multisig, settings.network, state.active);
    requireValid(prepared.hash === expectedHash && voter(snapshot, signer, state.agent?.key) &&
      canReview(state, signer, Date.now()) && reviewBinding(state) === original, CHANGED);
    requireValid(body.version === (state.active?.version ?? 0) + 1, CHANGED);
    requireValid(kind === "cosign" ? state.pending && state.pending.policy.hash === expectedHash &&
      canonicalJson(body) === canonicalJson(bodyOf(state.pending.policy)) : !state.pending, CHANGED);
  };
  check();
  // Reject malformed or out-of-range rule sets before a wallet can be prompted.
  parsePolicy({ ...body, hash: prepared.hash, signedBy: signer, sig: "1".repeat(64) });

  const refresh = async (last: SquadronSnapshot) => {
    check();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const [paired, latest] = await Promise.all([
      readMembership(settings, last, bounded), readState(host, multisig, snapshot, bounded),
    ]);
    check();
    requireValid(reviewBinding(latest) === original && voter(paired, signer, latest.agent?.key) &&
      canReview(latest, signer, Date.now()), CHANGED);
    return paired;
  };
  let paired = snapshot;
  const bytes = await requestVerifiedSignature(settings, () => !signal.aborted && current(), async () => {
    paired = await refresh(snapshot);
    check();
    try {
      return await sign(new TextEncoder().encode(prepared.message));
    } catch {
      throw new PolicyProblem("Not sent. The wallet didn’t sign this policy.", false, true);
    }
  });
  check();
  requireValid(bytes instanceof Uint8Array && bytes.length === 64, "Not sent. The wallet returned an invalid signature.");
  const signed = parsePolicy(signedPolicy(body, prepared.hash, signer, new Uint8Array(bytes)));
  const baseline = kind === "cosign" ? state.pending!.policy : signed;
  const verification = await checkPolicy(baseline, {
    multisig, snapshot: paired, previous: state.active,
    ...(kind === "cosign" ? { coSignatures: [{ signedBy: signed.signedBy, sig: signed.sig }] } : {}),
  });
  requireValid(verification.ok, "Not sent. The signature didn’t verify for this policy and wallet.");
  check();
  // A wallet may stay open while the active version, voters or threshold change.
  await verifySigningNetwork(settings);
  await refresh(paired);
  check();
  let sent = false;
  let answer: Approval | undefined;
  try {
    if (kind === "cosign") {
      answer = await host.endorse(multisig, { hash: signed.hash, signedBy: signer, sig: signed.sig }, grant.fetcher, signal);
      sent = true;
      checkCounts(answer, baseline, snapshot, state.agent?.key);
    } else {
      await host.write(multisig, signed, grant.fetcher, signal);
      sent = true;
    }
    requireValid(!signal.aborted && current() && Date.now() < grant.expiresAt, INTERRUPTED);
    // A successful PUT can still be pending. Only the public active record establishes promotion.
    const latest = await readState(host, multisig, snapshot, signal);
    const active = latest.active?.hash === prepared.hash;
    const result = active ? latest.active : latest.pending?.policy;
    requireValid(result && canonicalJson(result) === canonicalJson(baseline));
    if (answer) requireValid(active === (answer.state === "approved") && answer.signers.includes(signer));
    const counts = active ? latest.agent?.approval : latest.pending?.approval;
    if (counts && "signers" in counts) requireValid(counts.signers.includes(signer) &&
      counts.state === (active ? "approved" : "waitingForSignatures"));
    else requireValid(active && !counts);
    if (answer && counts && "signers" in counts) {
      requireValid(answer.signers.every(key => counts.signers.includes(key)));
    }
    requireValid(!signal.aborted && current(), INTERRUPTED);
    rememberActive(multisig, settings.network, latest.active);
    return { state: latest, active, version: body.version };
  } catch (error) {
    if (!sent && error instanceof PolicyProblem && !error.uncertain) throw error;
    throw new PolicyProblem(UNCONFIRMED, true);
  }
}
