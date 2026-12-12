/**
 * @opensquadron/policy: policy schema check, member signature check and evaluator.
 *
 * Types come from `@opensquadron/contracts/agentic` (`Policy`, `PolicyBody`, `PolicyEvaluation`); this package
 * adds no runtime dependency on another workspace package. Other packages import it by name, never by deep path.
 */
export {
  DEFAULT_PENDING_POLICY_TTL_MS,
  MAX_PENDING_POLICY_AUTHOR_REVISIONS,
  MAX_POLICY_VERSION,
  POLICY_REFUSAL_STATUS,
  PolicyRefusedError,
  assertPolicy,
  canReplacePendingPolicy,
  checkPolicy,
  checkPolicyThreshold,
  policyBody,
  policyHash,
  policyShapeProblems,
  policySigningMessage,
  preparePolicy,
  verifyMessageSignature,
} from "./signature.ts";
export type {
  PendingPolicyReplacementInput,
  PendingPolicyReplacementReason,
  PendingPolicyReplacementResult,
  PendingPolicySummary,
  PolicyCheck,
  PolicyCheckContext,
  PolicyRefusalCode,
  PolicySignature,
  PolicyThresholdResult,
} from "./signature.ts";
export { DEFAULT_STABLE_ASSETS, RATIO_PLACES, breaches, evaluate, evaluateOnChain, groupByTag, permissionMask } from "./evaluate.ts";
export type { PolicyInputs } from "./evaluate.ts";
export { canonicalJson } from "./canonical.ts";
