import type { Policy } from '@opensquadron/contracts/agentic';
import type { SquadronSnapshot } from '@opensquadron/contracts';
import policyJson from '@opensquadron/contracts/fixtures/agentic/policy.json' with { type: 'json' };
import snapshotJson from '@opensquadron/contracts/fixtures/core/snapshot.json' with { type: 'json' };

// Only evaluator/sizer inputs: signature validation belongs to POL-01's own suite.
export function policy(overrides: Partial<Policy> = {}): Policy {
  return { ...structuredClone(policyJson) as Policy, monthlySpendUsd: '100', minRunwayMonths: 6,
    hedgeBandPct: [], maxPoolImpactBps: 100, ...overrides };
}

export function snapshot(): SquadronSnapshot {
  return { ...structuredClone(snapshotJson) as SquadronSnapshot, spendingLimits: [] };
}

export function observation(caseId: string, values: Record<string, unknown>) {
  console.log(`QA09C_OBSERVATION ${JSON.stringify({ caseId, ...values })}`);
}
