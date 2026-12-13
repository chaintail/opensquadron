/**
 * @opensquadron/agent / audit: server-only exports.
 *
 * Chain proposal decoding, `ProposalAuditor`, SRV-05 notification store/sink adapters and SHA-256
 * notification dedupe live here and never reach a browser bundle.
 */
export * from "./index.ts";
export { decodeAuditProposal, maybeSimulateProposal } from "./decode.ts";
export type { DecodeAuditProposalOptions, DecodedAuditProposal } from "./decode.ts";
export {
  DEFAULT_AUDIT_HISTORY_LIMIT,
  DEFAULT_AUDIT_INTERVAL_MS,
  MAX_WATCHER_AUDIT_HINTS,
  ProposalAuditor,
  auditDedupeKey,
  createAuditNotification,
  createProposalAuditor,
  createSinkNotificationPublisher,
  createStoreNotificationPublisher,
  watcherProposalIndex,
} from "./auditor.ts";
