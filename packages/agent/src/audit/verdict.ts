/**
 * Pure verdict summarization, product-voice notification wording, text sanitization and append-only
 * deduplication helpers for the auditor duty. Safe for browser bundles.
 *
 * Security rule: no text from outside sources (token names, token symbols, proposal memos, route labels
 * or upstream error strings) is ever used to decide a verdict or copied unescaped into a notification.
 */
import {
  AddressSchema, NotificationSchema, PushPayloadSchema, U64Schema,
} from "@opensquadron/contracts";
import type {
  Address, Finding, FindingVerdict, Notification, ProposalView, PushPayload, Severity, U64,
} from "@opensquadron/contracts";
import { describePush } from "@opensquadron/decode";
import type { AuditEvent } from "../runner/index.ts";
import type { AuditNotification, AuditSummary, AuditVerdictWord } from "./types.ts";

export const AUDIT_PROPOSAL_KEY_PREFIX = "audit:proposal:";
export const AUDIT_RUN_ID_PREFIX = "audit-p-";
/** Fallback 64-hex hash used in `AgentRunRecord.policyHash` when a squadron has no signed policy stored. */
export const NO_POLICY_HASH = "0".repeat(64);

const MAX_REASON_CHARS = 240;

const VERDICT_RANK: Record<FindingVerdict, number> = { pass: 0, review: 1, stop: 2 };
const VERDICT_WORD: Record<FindingVerdict, AuditVerdictWord> = {
  pass: "Pass",
  review: "Review",
  stop: "Stop",
};
const VERDICT_SEVERITY: Record<FindingVerdict, Severity> = {
  pass: "info",
  review: "warn",
  stop: "danger",
};

/** Capitalized product-voice verdict word: `Pass`, `Review`, or `Stop`. */
export function verdictWord(verdict: FindingVerdict): AuditVerdictWord {
  return VERDICT_WORD[verdict];
}

/** Notification severity corresponding to an audit verdict. */
export function verdictSeverity(verdict: FindingVerdict): Severity {
  return VERDICT_SEVERITY[verdict];
}

/** Stable breach/dedupe key stored on append-only audit records for one proposal index. */
export function auditProposalKey(index: U64): string {
  const valid = U64Schema.parse(index);
  return `${AUDIT_PROPOSAL_KEY_PREFIX}${valid}`;
}

/** Extracts the proposal index from a stored audit dedupe key, or null for non-audit keys. */
export function parseAuditProposalKey(key: string | undefined): U64 | null {
  if (!key || !key.startsWith(AUDIT_PROPOSAL_KEY_PREFIX)) return null;
  const candidate = key.slice(AUDIT_PROPOSAL_KEY_PREFIX.length);
  const parsed = U64Schema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Deterministic run id for a completed proposal audit (`RUN_ID_PATTERN` compliant). */
export function auditRunId(index: U64): string {
  const valid = U64Schema.parse(index);
  return `${AUDIT_RUN_ID_PREFIX}${valid}`;
}

/** Extracts the proposal index from a default audit run id, or null if it is not one. */
export function parseAuditRunId(runId: string | undefined): U64 | null {
  if (!runId || !runId.startsWith(AUDIT_RUN_ID_PREFIX)) return null;
  const candidate = runId.slice(AUDIT_RUN_ID_PREFIX.length);
  const parsed = U64Schema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Stable source event identity passed to SRV-05 notification deduplication. */
export function auditEventId(multisig: Address, index: U64): string {
  const validMultisig = AddressSchema.parse(multisig);
  const validIndex = U64Schema.parse(index);
  return `audit:${validMultisig}:${validIndex}`;
}

/**
 * Reconstructs every proposal index already audited from the runner's append-only audit log.
 * Only completed `advised` audit runs suppress future audits; error runs remain retryable.
 */
export function auditedProposalIndexes(events: readonly AuditEvent[]): Set<U64> {
  const audited = new Set<U64>();
  for (const event of events) {
    if (event.kind !== "run") continue;
    if (event.resolution !== "advised" || event.record.status !== "advised") continue;
    const fromKey = parseAuditProposalKey(event.breachKey);
    if (fromKey !== null) {
      audited.add(fromKey);
      continue;
    }
    const fromRunId = parseAuditRunId(event.record.runId);
    if (fromRunId !== null) audited.add(fromRunId);
  }
  return audited;
}

/**
 * A decision to review, independent of a particular member's ability to act.
 * Squads v4 invalidates stale votes and configuration changes. Existing vault
 * and batch approvals survive. The recorded status belongs to the original
 * vote, even when the current threshold differs. This never authorizes execution.
 */
export function isAuditableProposal<T extends Pick<ProposalView, "kind" | "status" | "stale">>(
  proposal: T,
): proposal is T & { status: "active" | "approved" } {
  if (proposal.status === "active") return proposal.stale === false;
  return proposal.status === "approved" && (proposal.stale === false ||
    (proposal.stale === true && (proposal.kind === "vault" || proposal.kind === "batch")));
}

/**
 * Validates that `webOrigin` is a plain HTTPS origin with no credentials, path, query or fragment,
 * matching SRV-05 `notificationMessage`.
 */
export function validateWebOrigin(webOrigin: string): string {
  const origin = new URL(webOrigin);
  if (
    origin.protocol !== "https:"
    || origin.username
    || origin.password
    || origin.pathname !== "/"
    || origin.search
    || origin.hash
  ) {
    throw new Error("Notification links require an HTTPS origin");
  }
  return origin.origin;
}

/**
 * Defense-in-depth sanitizer for notification lines: strips control characters, line breaks and
 * Unicode bidirectional/zero-width overrides, escapes HTML markup characters (`&`, `<`, `>`), and
 * bounds length so no external string can spoof lines or markup.
 */
export function sanitizeNotificationText(text: string, maxLength = MAX_REASON_CHARS): string {
  const cleaned = text
    // Strip ASCII control characters (including CR, LF, TAB, NUL, DEL) and C1 controls.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    // Strip Unicode bidi overrides, directional isolates, zero-width characters and BOM.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    // Escape markup-significant characters.
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function hasArrayItems(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/**
 * Priority rank (lower wins) within a verdict tier so concrete proposal risks always decide over
 * missing-telemetry or unsimulated availability notices.
 */
function findingPriority(finding: Finding): number {
  if (finding.verdict === "stop") {
    if (finding.code === "ENDPOINT_MISMATCH" || finding.check === "endpoint.mismatch") return 1;
    if (finding.code === "VAULT_TAKEOVER") return 2;
    if (finding.code === "AGENT_CONFIG_PROPOSAL" || finding.check === "agent.configProposal") return 3;
    if (finding.code === "TOKEN_DELEGATE_OR_CLOSE" || finding.check === "authority.change") return 4;
    if (finding.code === "UNKNOWN_PROGRAM" || finding.check === "program.unknown") return 5;
    if (finding.code === "TOKEN_SECURITY" || finding.check === "token.security") return 6;
    if (finding.code === "SIMULATION_CONTRADICTED") return 7;
    if (finding.code === "PRICE_TOLERANCE_EXCEEDED") return 8;
    if (finding.code === "SIMULATION_FAILED" || finding.check === "simulation.verdict") return 9;
    return 10;
  }
  if (finding.verdict === "review") {
    if (finding.check === "authority.change" || finding.code === "AUTHORITY_CHANGE") return 1;
    if (finding.check === "agent.configProposal" || finding.code === "AGENT_CONFIG_PROPOSAL") return 2;
    if (finding.check === "proposal.decode") return 3;
    if (finding.check === "recipient.novelty") {
      const missing = finding.inputs.reason === "missingHistory" || finding.inputs.reason === "staleHistory";
      return missing ? 12 : 4;
    }
    if (finding.check === "payment.duplicate") {
      const concrete = hasArrayItems(finding.inputs.matchingProposals) || hasArrayItems(finding.inputs.repeatedTransfers);
      return concrete ? 5 : 13;
    }
    if (finding.check === "token.security" && finding.code === "TOKEN_SECURITY") return 6;
    if (finding.check === "token.holders" && finding.code === "TOKEN_SECURITY") return 7;
    if (finding.check === "treasury.share" && finding.code === "TREASURY_SHARE_HIGH") {
      return finding.inputs.sharePct !== undefined ? 8 : 14;
    }
    if (finding.check === "market.providerSpread" && finding.code === "PROVIDER_SPREAD_HIGH") return 9;
    if (finding.check === "market.poolDepth" && finding.code !== "DATA_STALE") return 10;
    if (finding.check === "simulation.verdict") {
      return finding.inputs.verdict === "unconfirmed" ? 11 : 15;
    }
    if (finding.code === "DATA_STALE") return 16;
    return 17;
  }
  return 100;
}

/**
 * Closed catalog of product-voice reasons keyed strictly by internal check ids, risk codes and
 * enum reason codes. Untrusted text (memos, token names, symbols, routes, upstream errors) is never
 * interpolated here.
 */
export function decidingReasonForFinding(finding: Finding): string {
  if (finding.verdict === "pass") return "All proposal checks passed.";

  switch (finding.check) {
    case "endpoint.mismatch":
      return "Two independent RPC endpoints did not agree on the proposal accounts.";
    case "program.unknown":
      return "Calls an instruction no decoder knows.";
    case "authority.change": {
      if (finding.code === "VAULT_TAKEOVER") return "Hands control of an account to another program.";
      if (finding.code === "TOKEN_DELEGATE_OR_CLOSE") return "Delegates token spending or closes a token account.";
      if (finding.verdict === "stop") return "Changes account control or token permissions.";
      return "Changes squadron configuration.";
    }
    case "agent.configProposal":
      return finding.verdict === "stop"
        ? "An agent key proposed a squadron configuration change."
        : "The configuration proposer could not be verified as a human member.";
    case "recipient.novelty": {
      if (finding.inputs.reason === "missingHistory" || finding.inputs.reason === "staleHistory") {
        return "Recipient history is unavailable or stale.";
      }
      return "First payment to a new recipient.";
    }
    case "payment.duplicate": {
      const concrete = hasArrayItems(finding.inputs.matchingProposals) || hasArrayItems(finding.inputs.repeatedTransfers);
      return concrete
        ? "Matches another payment in recent proposals."
        : "Payment history is unavailable or stale.";
    }
    case "treasury.share": {
      if (finding.code === "DATA_STALE") return "Treasury share uses stale data.";
      if (finding.inputs.sharePct === undefined) return "Treasury share could not be valued.";
      return "Proposal spends a large share of the treasury.";
    }
    case "simulation.verdict": {
      if (finding.code === "SIMULATION_CONTRADICTED") return "Simulation contradicted the decoded actions.";
      if (finding.inputs.verdict === "missing") return "Proposal has not been simulated.";
      if (finding.verdict === "stop") return "Simulation failed for this proposal.";
      return "Simulation is unconfirmed.";
    }
    case "data.stale":
      return "Required check data is unavailable or stale.";
    case "market.swapMinimum":
      return finding.verdict === "stop"
        ? "Minimum received is below the reference price tolerance."
        : "Reference price for this swap is unavailable or stale.";
    case "market.perpLimit":
      return finding.verdict === "stop"
        ? "Limit price is outside the reference price tolerance."
        : "Reference price for this perp order is unavailable or stale.";
    case "market.poolDepth":
      return finding.code === "DATA_STALE"
        ? "Pool liquidity data for this swap is unavailable or stale."
        : "Trade size is a large share of pool depth.";
    case "market.providerSpread":
      return finding.code === "PROVIDER_SPREAD_HIGH"
        ? "Market providers disagree on the reference price."
        : "Market providers could not be compared.";
    case "token.security": {
      if (finding.code === "ENDPOINT_MISMATCH") {
        return "Two independent RPC endpoints did not agree on the token mint.";
      }
      const r = finding.inputs.reason;
      if (finding.verdict === "stop") {
        if (r === "honeypot") return "Token is flagged as a honeypot.";
        if (r === "rugPull" || r === "fakeToken") return "Token is flagged as high risk.";
        return "Critical token security risk detected.";
      }
      if (finding.code === "DATA_STALE") return "Token security data is unavailable or stale.";
      if (r === "freezeAuthorityActive") return "Token mint has an active freeze authority.";
      if (r === "token2022TransferHook" || r === "token2022TransferFee") {
        return "Token-2022 mint carries a transfer hook or transfer fee.";
      }
      if (r === "mintAuthorityActive") return "Token mint has an active mint authority.";
      if (r === "token2022PermanentDelegate") return "Token-2022 mint has a permanent delegate.";
      if (r === "token2022DefaultFrozen") return "Token-2022 accounts start frozen by default.";
      if (r === "token2022NonTransferable") return "Token-2022 mint is non-transferable.";
      if (r === "token2022Pausable") return "Token-2022 mint can be paused.";
      if (r === "token2022MintCloseAuthority") return "Token-2022 mint has a close authority.";
      if (r === "lowLockedLiquidity") return "Locked pool liquidity is below the safety limit.";
      return "Token security flags require review.";
    }
    case "token.holders": {
      if (finding.code === "DATA_STALE") return "Token holder data is unavailable or stale.";
      const r = finding.inputs.reason;
      if (r === "holderCountLow") return "Token holder count is below the safety limit.";
      if (r === "developerHoldingHigh") return "Developer token holdings exceed the safety limit.";
      return "Token holder concentration exceeds the safety limit.";
    }
    case "proposal.decode":
      return finding.inputs.kind === "batch"
        ? "Batch proposal requires manual review."
        : "Proposal instructions could not be decoded cleanly.";
    default:
      if (finding.code === "ENDPOINT_MISMATCH") {
        return "Two independent RPC endpoints did not agree on the accounts.";
      }
      if (finding.verdict === "stop") return "A security check stopped this proposal.";
      return "A proposal check flagged this for review.";
  }
}

/**
 * Aggregates `Finding[]` into one overall verdict (`pass`, `review`, `stop`) and the single
 * product-voice reason that decided it. Fails closed to `review` when `findings` is empty.
 */
export function summarizeAuditFindings(findings: readonly Finding[]): AuditSummary {
  if (findings.length === 0) {
    return {
      verdict: "review",
      verdictWord: "Review",
      severity: "warn",
      decidingFinding: null,
      decidingCheck: "audit.none",
      reason: "No intelligence checks ran on this proposal.",
    };
  }

  let verdict: FindingVerdict = "pass";
  for (const f of findings) {
    if (VERDICT_RANK[f.verdict] > VERDICT_RANK[verdict]) verdict = f.verdict;
  }

  if (verdict === "pass") {
    return {
      verdict: "pass",
      verdictWord: "Pass",
      severity: "info",
      decidingFinding: null,
      decidingCheck: "all.pass",
      reason: "All proposal checks passed.",
    };
  }

  const matching = findings.filter((f) => f.verdict === verdict);
  let deciding = matching[0]!;
  let bestRank = findingPriority(deciding);
  for (let i = 1; i < matching.length; i++) {
    const candidate = matching[i]!;
    const rank = findingPriority(candidate);
    if (rank < bestRank) {
      deciding = candidate;
      bestRank = rank;
    }
  }

  return {
    verdict,
    verdictWord: verdictWord(verdict),
    severity: verdictSeverity(verdict),
    decidingFinding: deciding,
    decidingCheck: deciding.check,
    reason: sanitizeNotificationText(decidingReasonForFinding(deciding)),
  };
}

/**
 * Formats the `audit.verdict` notification body in the product's voice:
 * verdict word (`Pass`, `Review`, `Stop`), proposal reference (`Proposal #<index>`), and the single
 * deciding reason.
 */
export function formatAuditNotificationBody(input: { index: U64; summary: AuditSummary }): string {
  const index = U64Schema.parse(input.index);
  const word = verdictWord(input.summary.verdict);
  const reason = sanitizeNotificationText(input.summary.reason);
  return `${word} — Proposal #${index}\n${reason}`;
}

/**
 * Builds and validates the frozen `Notification` and `PushPayload` for an `audit.verdict` push.
 * The title comes from the shared wording table (`describePush("audit.verdict")`), and the payload
 * satisfies every invariant of SRV-05 `NotificationStore.enqueue`.
 */
export function buildAuditNotification(input: {
  multisig: Address;
  index: U64;
  summary: AuditSummary;
  webOrigin: string;
  dedupeKey: string;
  eventId?: string;
}): AuditNotification {
  const multisig = AddressSchema.parse(input.multisig);
  const index = U64Schema.parse(input.index);
  const origin = validateWebOrigin(input.webOrigin);
  if (!input.dedupeKey || input.dedupeKey.length > 256) {
    throw new Error("A bounded notification dedupe key is required");
  }
  const eventId = input.eventId ?? auditEventId(multisig, index);
  if (!eventId || eventId.length > 512) {
    throw new Error("A bounded source event identity is required");
  }

  const wording = describePush("audit.verdict", { index });
  const body = formatAuditNotificationBody({ index, summary: input.summary });
  const payload: PushPayload = PushPayloadSchema.parse({
    type: "audit.verdict",
    multisig,
    index,
    title: wording.title,
    body,
  });
  const notification: Notification = NotificationSchema.parse({
    type: "audit.verdict",
    severity: input.summary.severity,
    title: payload.title,
    body: payload.body,
    link: `${origin}/s/${multisig}/proposals/${index}`,
    dedupeKey: input.dedupeKey,
  });

  return {
    type: "audit.verdict",
    multisig,
    index,
    eventId,
    verdict: input.summary.verdict,
    verdictWord: input.summary.verdictWord,
    severity: input.summary.severity,
    reason: input.summary.reason,
    notification,
    payload,
  };
}
