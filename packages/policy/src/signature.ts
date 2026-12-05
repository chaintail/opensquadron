/**
 * Policy hash, signing message and the member signature check (contracts README, choices 1 and 9).
 *
 * - `hash` is SHA-256, lowercase hex, of `canonicalJson(policyBody(policy))`.
 * - A member signs the UTF-8 text `policySigningMessage(multisig, policy)` with the wallet's Ed25519 message
 *   signing; `sig` is base58.
 * - A policy is accepted only when its shape is valid, the hash matches, the signer is a human member of the
 *   squadron in the snapshot, the signature verifies, and the version rises over the stored one.
 *
 * Hashing and verification use WebCrypto (`globalThis.crypto.subtle`), so the same code runs in the browser,
 * on the server and in the agent.
 */
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { canonicalJson } from "./canonical.ts";
import { isExact } from "./exact.ts";

// ---- base58 ----

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

/** Base58 (Bitcoin alphabet) to bytes; null when the text is not base58. */
export function base58Decode(text: string): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== "string" || text.length === 0) return null;
  let value = 0n;
  for (const c of text) {
    const digit = INDEX.get(c);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const body: number[] = [];
  while (value > 0n) {
    body.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros += 1;
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

// ---- hash and message ----

/** The fields the policy hash covers: everything but `hash`, `signedBy` and `sig`. */
export function policyBody(p: Policy | PolicyBody): PolicyBody {
  const { hash: _h, signedBy: _s, sig: _g, ...body } = p as Policy;
  return body;
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto is not available in this runtime");
  return s;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 (lowercase hex) of `canonicalJson(policyBody(p))`: the value `Policy.hash` must hold. */
export async function policyHash(p: Policy | PolicyBody): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(policyBody(p)));
  return hex(await subtle().digest("SHA-256", bytes));
}

/** The text a member signs (`policySigningMessage` in contracts). */
export function policySigningMessage(multisig: Address, p: Pick<Policy, "version" | "hash">): string {
  return ["OpenSquadron policy", `multisig: ${multisig}`, `version: ${p.version}`, `hash: ${p.hash}`].join("\n");
}

/** Hash a policy body and give the message the member's wallet signs for it. */
export async function preparePolicy(multisig: Address, body: PolicyBody): Promise<{ hash: string; message: string }> {
  const hash = await policyHash(body);
  return { hash, message: policySigningMessage(multisig, { version: body.version, hash }) };
}

/** True when `sig` (base58) is `signer`'s Ed25519 signature over the UTF-8 `message`. */
export async function verifyMessageSignature(signer: Address, message: string, sig: string): Promise<boolean> {
  const key = base58Decode(signer);
  const signature = base58Decode(sig);
  if (!key || key.length !== 32 || !signature || signature.length !== 64) return false;
  try {
    const k = await subtle().importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await subtle().verify({ name: "Ed25519" }, k, signature, new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

// ---- shape ----

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Maximum policy version accepted (`2^53 - 2`). Refuses `Number.MAX_SAFE_INTEGER` by shape so a single
 * version jump cannot saturate JS integers, while remaining unreachable under consecutive +1 steps and
 * the per-member daily policy write bound.
 */
export const MAX_POLICY_VERSION = Number.MAX_SAFE_INTEGER - 1;

/** Default lifetime (24 hours) for an unapproved pending policy proposal collecting co-signatures (AG-16). */
export const DEFAULT_PENDING_POLICY_TTL_MS = 86_400_000;

/**
 * Maximum times the original author may revise their own un-cosigned pending draft without another
 * voting member co-signing (AG-19). Once reached, another voting member may replace the draft
 * immediately and further author revisions are refused.
 */
export const MAX_PENDING_POLICY_AUTHOR_REVISIONS = 3;

export interface PendingPolicySummary {
  version: number;
  hash: string;
  signedBy: Address;
  validSignatures: number;
  storedAt: number;
  expiresAt: number;
  /**
   * Cumulative exclusive lock deadline for this author on `(multisig, version)` (AG-19).
   * Never extended on author revisions or post-expiry re-submissions. Defaults to `expiresAt`.
   */
  lockExpiresAt?: number;
  /** Number of author revisions applied to this pending slot (starts at 0, AG-19). */
  revisionCount?: number;
}

export interface PendingPolicyReplacementInput {
  existing: PendingPolicySummary;
  incoming: {
    version: number;
    hash: string;
    signedBy: Address;
    validSignatures: number;
  };
  now: number;
  /** Override for maximum author revisions before another voter may replace. Defaults to `MAX_PENDING_POLICY_AUTHOR_REVISIONS` (3). */
  maxAuthorRevisions?: number;
}

export type PendingPolicyReplacementReason =
  | "stale-version"
  | "expired"
  | "author-slot-expired"
  | "over-revised"
  | "invalid-existing"
  | "more-signatures"
  | "author-revision";

export type PendingPolicyReplacementResult =
  | { allowed: true; reason: PendingPolicyReplacementReason }
  | {
      allowed: false;
      code: "PENDING_POLICY_DUPLICATE" | "PENDING_POLICY_LOCKED" | "PENDING_POLICY_REVISION_LIMIT";
      detail: string;
    };

/**
 * Pure replacement rule for the single pending policy slot on a `threshold > 1` squadron (AG-16, AG-19).
 *
 * A new pending proposal replaces an existing pending proposal only when:
 * - the existing pending row is for a stale version, has expired, or has zero remaining valid voting
 *   signers (e.g. its author lost Vote permission or was removed on chain); OR
 * - the incoming proposal carries strictly more distinct valid voting human signatures than the
 *   existing pending proposal (preventing single-member squatting); OR
 * - the existing pending proposal is still un-cosigned (`existing.validSignatures === 1`) and:
 *   - another voting member submits after the author's cumulative slot lock (`lockExpiresAt`) expired
 *     or after the author reached `maxAuthorRevisions` (AG-19); OR
 *   - the original author revises their own draft while below `maxAuthorRevisions` (without extending
 *     expiry or `lockExpiresAt`).
 */
export function canReplacePendingPolicy(input: PendingPolicyReplacementInput): PendingPolicyReplacementResult {
  const { existing, incoming, now } = input;
  const maxRevisions = input.maxAuthorRevisions ?? MAX_PENDING_POLICY_AUTHOR_REVISIONS;
  const revisionCount = existing.revisionCount ?? 0;
  const lockExpiresAt = existing.lockExpiresAt ?? existing.expiresAt;

  if (existing.version !== incoming.version) {
    return { allowed: true, reason: "stale-version" };
  }
  if (now >= existing.expiresAt) {
    return { allowed: true, reason: "expired" };
  }
  if (existing.validSignatures <= 0) {
    return { allowed: true, reason: "invalid-existing" };
  }
  if (incoming.validSignatures > existing.validSignatures) {
    return { allowed: true, reason: "more-signatures" };
  }
  if (incoming.hash === existing.hash) {
    return {
      allowed: false,
      code: "PENDING_POLICY_DUPLICATE",
      detail: "This policy version is already pending signatures.",
    };
  }
  if (existing.validSignatures === 1) {
    if (incoming.signedBy !== existing.signedBy) {
      if (now >= lockExpiresAt) {
        return { allowed: true, reason: "author-slot-expired" };
      }
      if (revisionCount >= maxRevisions) {
        return { allowed: true, reason: "over-revised" };
      }
    } else {
      if (revisionCount >= maxRevisions) {
        return {
          allowed: false,
          code: "PENDING_POLICY_REVISION_LIMIT",
          detail: `This pending policy has reached the maximum author revisions (${maxRevisions}); wait for co-signatures or let another voting member submit a proposal.`,
        };
      }
      return { allowed: true, reason: "author-revision" };
    }
  }
  return {
    allowed: false,
    code: "PENDING_POLICY_LOCKED",
    detail: "A pending policy proposal is still collecting signatures; wait for it to expire or submit a proposal with more voting signatures.",
  };
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
}
function isAddress(v: unknown): v is Address {
  return typeof v === "string" && base58Decode(v)?.length === 32;
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[]): string | null {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  return extra === undefined ? null : extra;
}

const POLICY_KEYS = [
  "version", "hash", "monthlySpendUsd", "minRunwayMonths", "maxSingleAssetPct", "maxExecutionDiscountBps",
  "maxProviderSpreadBps", "maxPoolImpactBps", "hedgeBandPct", "maxLeverage", "allowedPrograms", "agent", "signedBy", "sig",
] as const;
const ACTIONS = ["swap", "hedge", "alert"];

/**
 * The problems with a policy's shape, as `field: problem` lines; empty when it matches `PolicySchema` in contracts.
 * Money fields must be non-negative exact decimals here: a negative spend or leverage cap has no meaning.
 */
export function policyShapeProblems(p: unknown): string[] {
  if (!isPlainObject(p)) return ["policy: not an object"];
  const out: string[] = [];
  const extra = onlyKeys(p, POLICY_KEYS);
  if (extra !== null) out.push(`${extra}: not a policy field`);
  if (!isInt(p.version, 1, MAX_POLICY_VERSION)) out.push(`version: integer 1 to ${MAX_POLICY_VERSION}`);
  if (typeof p.hash !== "string" || !HEX64.test(p.hash)) out.push("hash: 64 lowercase hex digits");
  for (const f of ["monthlySpendUsd", "maxLeverage"] as const) {
    if (!isExact(p[f]) || p[f].startsWith("-")) out.push(`${f}: non-negative exact decimal string`);
  }
  if (!isInt(p.minRunwayMonths, 0, 120)) out.push("minRunwayMonths: integer 0 to 120");
  if (!isInt(p.maxSingleAssetPct, 1, 100)) out.push("maxSingleAssetPct: integer 1 to 100");
  for (const f of ["maxExecutionDiscountBps", "maxProviderSpreadBps", "maxPoolImpactBps"] as const) {
    if (!isInt(p[f], 0, 10000)) out.push(`${f}: integer 0 to 10000`);
  }
  if (!Array.isArray(p.hedgeBandPct)) out.push("hedgeBandPct: array");
  else {
    const seen = new Set<string>();
    p.hedgeBandPct.forEach((b: unknown, i) => {
      if (!isPlainObject(b) || onlyKeys(b, ["symbol", "min", "max"]) !== null) return out.push(`hedgeBandPct[${i}]: { symbol, min, max }`);
      if (typeof b.symbol !== "string" || !/^[A-Za-z0-9._-]{1,16}$/.test(b.symbol)) out.push(`hedgeBandPct[${i}].symbol: 1 to 16 of [A-Za-z0-9._-]`);
      else if (seen.has(b.symbol)) out.push(`hedgeBandPct[${i}].symbol: ${b.symbol} appears twice`);
      else seen.add(b.symbol);
      if (!isInt(b.min, 0, 100) || !isInt(b.max, 0, 100)) out.push(`hedgeBandPct[${i}]: min and max integers 0 to 100`);
      else if (b.min > b.max) out.push(`hedgeBandPct[${i}]: min above max`);
      return undefined;
    });
  }
  if (p.allowedPrograms !== undefined && (!Array.isArray(p.allowedPrograms) || !p.allowedPrograms.every(isAddress))) {
    out.push("allowedPrograms: array of addresses");
  }
  const a = p.agent;
  if (!isPlainObject(a) || onlyKeys(a, ["mayPropose", "maxProposalsPerDay", "actions"]) !== null) out.push("agent: { mayPropose, maxProposalsPerDay, actions }");
  else {
    if (typeof a.mayPropose !== "boolean") out.push("agent.mayPropose: boolean");
    if (!isInt(a.maxProposalsPerDay, 0, 100)) out.push("agent.maxProposalsPerDay: integer 0 to 100");
    if (!Array.isArray(a.actions) || !a.actions.every((x) => ACTIONS.includes(x as string))) out.push("agent.actions: swap, hedge or alert");
  }
  if (!isAddress(p.signedBy)) out.push("signedBy: address");
  if (typeof p.sig !== "string" || base58Decode(p.sig)?.length !== 64) out.push("sig: base58 of 64 bytes");
  return out;
}

// ---- the check ----

export type PolicyRefusalCode =
  | "MALFORMED"
  | "HASH_MISMATCH"
  | "WRONG_SQUADRON"
  | "NOT_A_MEMBER"
  | "SIGNER_IS_AGENT"
  | "SIGNER_CANNOT_VOTE"
  | "BAD_SIGNATURE"
  | "THRESHOLD_NOT_MET"
  | "VERSION_NOT_RISING"
  | "VERSION_NOT_CONSECUTIVE";

/** HTTP status the policy route answers with for each refusal (contracts README, choice 9). */
export const POLICY_REFUSAL_STATUS = {
  MALFORMED: 400,
  HASH_MISMATCH: 400,
  WRONG_SQUADRON: 400,
  NOT_A_MEMBER: 403,
  SIGNER_IS_AGENT: 403,
  SIGNER_CANNOT_VOTE: 403,
  BAD_SIGNATURE: 403,
  THRESHOLD_NOT_MET: 403,
  VERSION_NOT_RISING: 409,
  VERSION_NOT_CONSECUTIVE: 409,
} as const satisfies Record<PolicyRefusalCode, 400 | 403 | 409>;

export interface PolicySignature {
  signedBy: Address;
  sig: string;
}

export type PolicyCheck =
  | { ok: true; policy: Policy }
  | { ok: false; code: PolicyRefusalCode; status: 400 | 403 | 409; detail: string };

export interface PolicyCheckContext {
  /** The squadron the policy is stored for. */
  multisig: Address;
  /** The squadron as read from chain; its members decide who may sign. */
  snapshot: SquadronSnapshot;
  /**
   * The stored policy when writing a new policy (`null` when none is stored yet: expects version 1;
   * `{ version }` expects `version + 1`). Omit (`undefined`) when verifying an already-stored policy.
   */
  previous?: Pick<Policy, "version"> | null;
  /** Additional member signatures over the same policy signing message (for threshold checks). */
  coSignatures?: readonly PolicySignature[];
  /** When true, distinct valid voting human member signatures must reach `snapshot.threshold`. */
  requireThreshold?: boolean;
}

function refuse(code: PolicyRefusalCode, detail: string): PolicyCheck {
  return { ok: false, code, status: POLICY_REFUSAL_STATUS[code], detail };
}

async function checkSignerSignature(
  signer: unknown,
  sig: unknown,
  message: string,
  version: number,
  ctx: PolicyCheckContext,
): Promise<PolicyCheck | Address> {
  if (!isAddress(signer) || typeof sig !== "string" || base58Decode(sig)?.length !== 64) {
    return refuse("MALFORMED", "signature entry must carry a valid address and base58 64-byte signature");
  }
  const member = ctx.snapshot.members.find((m) => m.key === signer);
  if (!member) return refuse("NOT_A_MEMBER", `${signer} is not a member of ${ctx.multisig}`);
  if (member.kind !== "human") return refuse("SIGNER_IS_AGENT", `${signer} is an agent key; only a human member signs a policy`);
  if (!member.vote) return refuse("SIGNER_CANNOT_VOTE", `${signer} does not hold Vote permission on chain; only voting members sign a policy`);
  if (!(await verifyMessageSignature(signer, message, sig))) {
    return refuse("BAD_SIGNATURE", `signature does not verify for ${signer} over policy version ${version}`);
  }
  return signer;
}

/**
 * Accept a member-signed policy or say why not. Nothing about the policy is trusted before this passes:
 * the agent and the policy route call it before storing or evaluating a policy.
 */
export async function checkPolicy(policy: unknown, ctx: PolicyCheckContext): Promise<PolicyCheck> {
  const problems = policyShapeProblems(policy);
  if (problems.length > 0) return refuse("MALFORMED", problems.join("; "));
  const p = policy as Policy;
  if (ctx.snapshot.multisig !== ctx.multisig) {
    return refuse("WRONG_SQUADRON", `snapshot is of ${ctx.snapshot.multisig}, policy is for ${ctx.multisig}`);
  }
  const expected = await policyHash(p);
  if (expected !== p.hash) return refuse("HASH_MISMATCH", `hash ${p.hash} does not match the body (${expected})`);
  const message = policySigningMessage(ctx.multisig, p);
  const primary = await checkSignerSignature(p.signedBy, p.sig, message, p.version, ctx);
  if (typeof primary !== "string") return primary;
  const validVoters = new Set<Address>([primary]);
  if (ctx.coSignatures !== undefined) {
    for (const extra of ctx.coSignatures) {
      const checked = await checkSignerSignature(extra.signedBy, extra.sig, message, p.version, ctx);
      if (typeof checked !== "string") return checked;
      validVoters.add(checked);
    }
  }
  if (ctx.requireThreshold === true && validVoters.size < ctx.snapshot.threshold) {
    return refuse(
      "THRESHOLD_NOT_MET",
      `${validVoters.size} valid voting member signature(s) do not reach the squadron threshold of ${ctx.snapshot.threshold}`,
    );
  }
  if (ctx.previous === null && p.version !== 1) {
    return refuse("VERSION_NOT_CONSECUTIVE", `first policy version must be 1, got ${p.version}`);
  }
  if (ctx.previous !== undefined && ctx.previous !== null) {
    if (p.version <= ctx.previous.version) {
      return refuse("VERSION_NOT_RISING", `version ${p.version} is not above the stored version ${ctx.previous.version}`);
    }
    if (p.version !== ctx.previous.version + 1) {
      return refuse(
        "VERSION_NOT_CONSECUTIVE",
        `version ${p.version} must be ${ctx.previous.version + 1} (stored version is ${ctx.previous.version})`,
      );
    }
  }
  return { ok: true, policy: p };
}

export type PolicyThresholdResult =
  | {
      ok: true;
      state: "approved";
      policy: Policy;
      threshold: number;
      validSignatures: number;
      remainingSignatures: 0;
      signers: Address[];
      message: string;
    }
  | {
      ok: false;
      state: "waitingForSignatures";
      policy: Policy;
      code: "THRESHOLD_NOT_MET";
      status: 403;
      detail: string;
      threshold: number;
      validSignatures: number;
      remainingSignatures: number;
      signers: Address[];
      message: string;
    }
  | {
      ok: false;
      state: "invalid";
      code: Exclude<PolicyRefusalCode, "THRESHOLD_NOT_MET">;
      status: 400 | 403 | 409;
      detail: string;
      threshold: number;
      validSignatures: 0;
      remainingSignatures: number;
      signers: [];
      message: string;
    };

/**
 * Evaluates a stored policy and any additional co-signatures against `ctx.snapshot.threshold` using
 * `checkPolicy(..., { requireThreshold: true })`. Only distinct current voting human members count;
 * agent keys, non-voters, removed members and invalid co-signatures are ignored toward the threshold.
 */
export async function checkPolicyThreshold(
  policy: unknown,
  ctx: Omit<PolicyCheckContext, "requireThreshold">,
): Promise<PolicyThresholdResult> {
  const base = await checkPolicy(policy, {
    multisig: ctx.multisig,
    snapshot: ctx.snapshot,
    ...(ctx.previous !== undefined ? { previous: ctx.previous } : {}),
  });
  if (!base.ok) {
    return {
      ok: false,
      state: "invalid",
      code: base.code as Exclude<PolicyRefusalCode, "THRESHOLD_NOT_MET">,
      status: base.status,
      detail: base.detail,
      threshold: ctx.snapshot.threshold,
      validSignatures: 0,
      remainingSignatures: ctx.snapshot.threshold,
      signers: [],
      message: base.detail,
    };
  }
  const p = base.policy;
  const message = policySigningMessage(ctx.multisig, p);
  const seen = new Set<Address>([p.signedBy]);
  const validCoSignatures: PolicySignature[] = [];
  for (const extra of ctx.coSignatures ?? []) {
    if (seen.has(extra.signedBy)) continue;
    const checked = await checkSignerSignature(extra.signedBy, extra.sig, message, p.version, ctx);
    if (typeof checked !== "string") continue;
    seen.add(checked);
    validCoSignatures.push(extra);
  }
  const checked = await checkPolicy(p, {
    multisig: ctx.multisig,
    snapshot: ctx.snapshot,
    coSignatures: validCoSignatures,
    requireThreshold: true,
  });
  const signers = [...seen];
  if (checked.ok) {
    return {
      ok: true,
      state: "approved",
      policy: checked.policy,
      threshold: ctx.snapshot.threshold,
      validSignatures: signers.length,
      remainingSignatures: 0,
      signers,
      message: `policy approved (${signers.length} of ${ctx.snapshot.threshold} ${ctx.snapshot.threshold === 1 ? "signature" : "signatures"})`,
    };
  }
  if (checked.code === "THRESHOLD_NOT_MET") {
    const remainingSignatures = Math.max(1, ctx.snapshot.threshold - signers.length);
    const waitingMessage = remainingSignatures === 1
      ? "waiting for 1 more signature"
      : `waiting for ${remainingSignatures} more signatures`;
    return {
      ok: false,
      state: "waitingForSignatures",
      policy: p,
      code: "THRESHOLD_NOT_MET",
      status: 403,
      detail: checked.detail,
      threshold: ctx.snapshot.threshold,
      validSignatures: signers.length,
      remainingSignatures,
      signers,
      message: waitingMessage,
    };
  }
  return {
    ok: false,
    state: "invalid",
    code: checked.code,
    status: checked.status,
    detail: checked.detail,
    threshold: ctx.snapshot.threshold,
    validSignatures: 0,
    remainingSignatures: ctx.snapshot.threshold,
    signers: [],
    message: checked.detail,
  };
}

/** Thrown by `assertPolicy`. */
export class PolicyRefusedError extends Error {
  readonly code: PolicyRefusalCode;
  readonly status: 400 | 403 | 409;
  constructor(code: PolicyRefusalCode, status: 400 | 403 | 409, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "PolicyRefusedError";
    this.code = code;
    this.status = status;
  }
}

/** `checkPolicy`, returning the policy or throwing `PolicyRefusedError`. */
export async function assertPolicy(policy: unknown, ctx: PolicyCheckContext): Promise<Policy> {
  const r = await checkPolicy(policy, ctx);
  if (!r.ok) throw new PolicyRefusedError(r.code, r.status, r.detail);
  return r.policy;
}
