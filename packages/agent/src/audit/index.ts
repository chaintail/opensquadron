/**
 * @opensquadron/agent / audit
 *
 * Pure verdict summarization, product-voice notification formatting, text sanitization,
 * append-only deduplication helpers and intelligence orchestration. Safe for browser bundles;
 * the chain-backed `ProposalAuditor` and SRV-05 delivery adapters live in `./server.ts`.
 */
export {
  AUDIT_PROPOSAL_KEY_PREFIX,
  AUDIT_RUN_ID_PREFIX,
  NO_POLICY_HASH,
  auditEventId,
  auditProposalKey,
  auditRunId,
  auditedProposalIndexes,
  buildAuditNotification,
  decidingReasonForFinding,
  formatAuditNotificationBody,
  isAuditableProposal,
  parseAuditProposalKey,
  parseAuditRunId,
  sanitizeNotificationText,
  summarizeAuditFindings,
  validateWebOrigin,
  verdictSeverity,
  verdictWord,
} from "./verdict.ts";
export {
  computeTreasuryShare,
  perpReferenceKey,
  publicOrigin,
  publicRead,
  runAuditIntelligence,
} from "./checks.ts";
export type {
  AuditIntelligenceInput,
  AuditMarketSource,
  AuditNotification,
  AuditNotificationStoreLike,
  AuditNotifier,
  AuditProposalResult,
  AuditReadOnlyRpc,
  AuditScanResult,
  AuditSummary,
  AuditTreasury,
  AuditVerdictWord,
  AuditorStartOptions,
  ProposalAuditorOptions,
} from "./types.ts";
