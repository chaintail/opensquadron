/**
 * @opensquadron/agent / runner
 *
 * Pure runner rules, permission invariants, breach deduplication and pagination helpers. Safe for browser
 * bundles; the append-only file store and proposal-creating runner live in `./server.ts`.
 */
export {
  AgentPermissionError,
  assertInitiateOnlyMember,
  breachKeyForOption,
  checkAgentMemberPermissions,
  computeBlockedBreaches,
  countProposalsOnUtcDay,
  isAgentPermissionError,
  paginateRuns,
  trackedProposalIndexes,
  utcDayOf,
  withAgentMemberKind,
} from "./rules.ts";
export type {
  AgentAuditStore,
  AgentPermissionCheck,
  AgentPermissionRefusalCode,
  AgentRunnerCommonOptions,
  AgentRunnerNotification,
  AgentRunStats,
  AgentTrigger,
  AuditEvent,
  BaseAgentTrigger,
  BreachBlock,
  BreachBlockReason,
  ListRunsOptions,
  ObservedProposalState,
  ProposalAttempt,
  ProposalChainState,
  RefusedOptionSummary,
  RunnerHooks,
  RunnerScheduleHandle,
  RunnerStartOptions,
  RunResolution,
  StoredRunEvent,
  WatcherTriggerEvent,
} from "./types.ts";
