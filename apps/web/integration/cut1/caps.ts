/**
 * Spend-cap and pre-flight / post-flight safety checks for the Cut 1 integration driver.
 *
 * Every money comparison uses `@opensquadron/risk` exact decimals or `bigint` raw integer units.
 * Zero JavaScript floats are used for money, prices, or token amounts.
 */
import type { Address, DecodedAction, Exact, PerpPosition, ProposalView, SquadronSnapshot, U64 } from "@opensquadron/contracts";
import { compare, toRaw } from "@opensquadron/risk";
import { HARD_CAP_CEILINGS, MIN_PREFLIGHT_BALANCES, REHEARSAL_SQUADRON } from "./config.ts";
import type { SpendCaps } from "./config.ts";

export class CapViolationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CapViolationError";
    this.code = code;
  }
}

export interface BalanceLedger {
  readonly vaultLamports: U64;
  readonly vaultUsdcRaw: U64;
  readonly member1Lamports: U64;
  readonly member2Lamports: U64;
  readonly rentPayerAddress?: Address;
  readonly rentPayerLamports?: U64;
  readonly slots: readonly number[];
  readonly observedAt: string;
}

export interface SpendDelta {
  readonly totalLamportsOutflow: U64;
  readonly vaultLamportsOutflow: U64;
  readonly vaultUsdcOutflowRaw: U64;
  readonly member1LamportsOutflow: U64;
  readonly member2LamportsOutflow: U64;
  readonly rentPayerLamportsOutflow: U64;
}

/** Verifies every cap field is positive and does not exceed hardcoded upper ceilings. */
export function assertCapsWithinCeilings(caps: SpendCaps): void {
  if (compare(caps.maxPositionUsd, "0") <= 0 || compare(caps.maxPositionUsd, HARD_CAP_CEILINGS.maxPositionUsd) > 0) {
    throw new CapViolationError(
      "POSITION_CAP_INVALID",
      `maxPositionUsd ${caps.maxPositionUsd} must be in (0, ${HARD_CAP_CEILINGS.maxPositionUsd}]`,
    );
  }
  if (BigInt(caps.maxLamports) <= 0n || BigInt(caps.maxLamports) > BigInt(HARD_CAP_CEILINGS.maxLamports)) {
    throw new CapViolationError(
      "LAMPORTS_CAP_INVALID",
      `maxLamports ${caps.maxLamports} must be in (0, ${HARD_CAP_CEILINGS.maxLamports}]`,
    );
  }
  if (BigInt(caps.maxUsdcRaw) <= 0n || BigInt(caps.maxUsdcRaw) > BigInt(HARD_CAP_CEILINGS.maxUsdcRaw)) {
    throw new CapViolationError(
      "USDC_CAP_INVALID",
      `maxUsdcRaw ${caps.maxUsdcRaw} must be in (0, ${HARD_CAP_CEILINGS.maxUsdcRaw}]`,
    );
  }
  if (BigInt(caps.maxNetUsdcLossRaw) <= 0n || BigInt(caps.maxNetUsdcLossRaw) > BigInt(HARD_CAP_CEILINGS.maxNetUsdcLossRaw)) {
    throw new CapViolationError(
      "USDC_LOSS_CAP_INVALID",
      `maxNetUsdcLossRaw ${caps.maxNetUsdcLossRaw} must be in (0, ${HARD_CAP_CEILINGS.maxNetUsdcLossRaw}]`,
    );
  }
  if (
    BigInt(caps.maxPriorityFeeLamports) <= 0n ||
    BigInt(caps.maxPriorityFeeLamports) > BigInt(HARD_CAP_CEILINGS.maxPriorityFeeLamports)
  ) {
    throw new CapViolationError(
      "PRIORITY_FEE_CAP_INVALID",
      `maxPriorityFeeLamports ${caps.maxPriorityFeeLamports} must be in (0, ${HARD_CAP_CEILINGS.maxPriorityFeeLamports}]`,
    );
  }
}

/** Checks that a decoded `perp.open` action stays strictly within position size and USDC caps. */
export function assertOpenActionWithinCaps(
  action: DecodedAction & { kind: "perp.open" },
  caps: SpendCaps,
): void {
  assertCapsWithinCeilings(caps);
  if (!action.sizeUsd) {
    throw new CapViolationError("POSITION_SIZE_MISSING", "Decoded perp.open action carries no sizeUsd");
  }
  if (compare(action.sizeUsd, "0") <= 0) {
    throw new CapViolationError("POSITION_SIZE_INVALID", `Decoded perp.open sizeUsd ${action.sizeUsd} must be positive`);
  }
  if (compare(action.sizeUsd, caps.maxPositionUsd) > 0) {
    throw new CapViolationError(
      "POSITION_CAP_EXCEEDED",
      `Decoded perp.open sizeUsd ${action.sizeUsd} exceeds cap ${caps.maxPositionUsd}`,
    );
  }
  if (!action.collateral) {
    throw new CapViolationError("COLLATERAL_MISSING", "Decoded perp.open action carries no collateral");
  }
  const collateralRaw = BigInt(toRaw(action.collateral.amount, action.collateral.asset.decimals, "ceil"));
  if (collateralRaw <= 0n) {
    throw new CapViolationError("COLLATERAL_INVALID", "Decoded perp.open collateral must be positive");
  }
  if (collateralRaw > BigInt(caps.maxUsdcRaw)) {
    throw new CapViolationError(
      "USDC_CAP_EXCEEDED",
      `Decoded perp.open collateral ${collateralRaw.toString()} raw USDC exceeds cap ${caps.maxUsdcRaw}`,
    );
  }
}

function nonNegativeDelta(before: U64, after: U64): bigint {
  const diff = BigInt(before) - BigInt(after);
  return diff > 0n ? diff : 0n;
}

/**
 * Computes net outflow across vault, member 1, member 2, and distinct rent payer (if different from
 * member 1 and member 2 so a shared key is never double-counted).
 */
export function computeSpendDelta(
  before: BalanceLedger,
  after: BalanceLedger,
  member1: Address,
  member2: Address,
): SpendDelta {
  const vaultLamportsOutflow = nonNegativeDelta(before.vaultLamports, after.vaultLamports);
  const member1LamportsOutflow = nonNegativeDelta(before.member1Lamports, after.member1Lamports);
  const member2LamportsOutflow = nonNegativeDelta(before.member2Lamports, after.member2Lamports);
  const distinctRentPayer =
    before.rentPayerAddress !== undefined &&
    before.rentPayerAddress !== member1 &&
    before.rentPayerAddress !== member2 &&
    before.rentPayerLamports !== undefined &&
    after.rentPayerLamports !== undefined;
  const rentPayerLamportsOutflow = distinctRentPayer
    ? nonNegativeDelta(before.rentPayerLamports!, after.rentPayerLamports!)
    : 0n;
  const totalLamportsOutflow =
    vaultLamportsOutflow + member1LamportsOutflow + member2LamportsOutflow + rentPayerLamportsOutflow;
  const vaultUsdcOutflowRaw = nonNegativeDelta(before.vaultUsdcRaw, after.vaultUsdcRaw);

  return {
    totalLamportsOutflow: totalLamportsOutflow.toString(),
    vaultLamportsOutflow: vaultLamportsOutflow.toString(),
    vaultUsdcOutflowRaw: vaultUsdcOutflowRaw.toString(),
    member1LamportsOutflow: member1LamportsOutflow.toString(),
    member2LamportsOutflow: member2LamportsOutflow.toString(),
    rentPayerLamportsOutflow: rentPayerLamportsOutflow.toString(),
  };
}

/**
 * Enforces lamports and USDC spend caps before or after a live transaction.
 * When `positionClosed` is true (post-flight), also enforces `maxNetUsdcLossRaw`.
 */
export function assertRunSpendWithinCaps(input: {
  before: BalanceLedger;
  current: BalanceLedger;
  member1: Address;
  member2: Address;
  caps: SpendCaps;
  nextEstimatedLamports?: U64;
  nextEstimatedUsdcRaw?: U64;
  positionClosed: boolean;
}): SpendDelta {
  assertCapsWithinCeilings(input.caps);
  const delta = computeSpendDelta(input.before, input.current, input.member1, input.member2);
  const projectedLamports = BigInt(delta.totalLamportsOutflow) + BigInt(input.nextEstimatedLamports ?? "0");
  if (projectedLamports > BigInt(input.caps.maxLamports)) {
    throw new CapViolationError(
      "LAMPORTS_CAP_EXCEEDED",
      `Projected lamports moved (${projectedLamports.toString()}) exceeds cap ${input.caps.maxLamports}`,
    );
  }
  const projectedUsdc = BigInt(delta.vaultUsdcOutflowRaw) + BigInt(input.nextEstimatedUsdcRaw ?? "0");
  if (projectedUsdc > BigInt(input.caps.maxUsdcRaw)) {
    throw new CapViolationError(
      "USDC_CAP_EXCEEDED",
      `Projected USDC moved (${projectedUsdc.toString()} raw) exceeds cap ${input.caps.maxUsdcRaw}`,
    );
  }
  if (input.positionClosed && BigInt(delta.vaultUsdcOutflowRaw) > BigInt(input.caps.maxNetUsdcLossRaw)) {
    throw new CapViolationError(
      "USDC_NET_LOSS_CAP_EXCEEDED",
      `Net USDC loss after close (${delta.vaultUsdcOutflowRaw} raw) exceeds cap ${input.caps.maxNetUsdcLossRaw}`,
    );
  }
  return delta;
}

/** Verifies the target squadron matches the rehearsal squadron's expected governance invariants. */
export function assertRehearsalSnapshot(
  snapshot: SquadronSnapshot,
  expected: { multisig: Address; member1: Address; member2: Address },
): void {
  if (snapshot.multisig !== expected.multisig) {
    throw new CapViolationError("WRONG_MULTISIG", `Expected multisig ${expected.multisig}, got ${snapshot.multisig}`);
  }
  if (snapshot.threshold !== REHEARSAL_SQUADRON.threshold) {
    throw new CapViolationError(
      "UNEXPECTED_THRESHOLD",
      `Expected threshold ${REHEARSAL_SQUADRON.threshold}, got ${snapshot.threshold}`,
    );
  }
  if (snapshot.timeLockSec !== REHEARSAL_SQUADRON.timeLockSec) {
    throw new CapViolationError(
      "UNEXPECTED_TIMELOCK",
      `Expected timeLockSec ${REHEARSAL_SQUADRON.timeLockSec}, got ${snapshot.timeLockSec}`,
    );
  }
  if (snapshot.configAuthority !== null) {
    throw new CapViolationError(
      "CONTROLLED_MULTISIG",
      `Expected autonomous multisig (configAuthority null), got ${snapshot.configAuthority}`,
    );
  }
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (!vault0) {
    throw new CapViolationError("MISSING_VAULT", "Squadron has no vault 0");
  }
  for (const key of [expected.member1, expected.member2]) {
    const m = snapshot.members.find((x) => x.key === key);
    if (!m || !m.initiate || !m.vote || !m.execute) {
      throw new CapViolationError(
        "MEMBER_PERMISSIONS_INVALID",
        `Configured member ${key} is missing Propose/Vote/Execute permissions on ${snapshot.multisig}`,
      );
    }
  }
}

/** Refuses pre-flight when vault or member balances are below what the Cut 1 path needs. */
export function assertPreflightBalances(
  balances: BalanceLedger,
  options: {
    minVaultLamports?: U64;
    minVaultUsdcRaw?: U64;
    minMember1Lamports?: U64;
    minMember2Lamports?: U64;
    minRentPayerLamports?: U64;
    skipVaultUsdcMin?: boolean;
  } = {},
): void {
  const minVaultSol = BigInt(options.minVaultLamports ?? MIN_PREFLIGHT_BALANCES.vaultLamports);
  const minVaultUsdc = BigInt(options.minVaultUsdcRaw ?? MIN_PREFLIGHT_BALANCES.vaultUsdcRaw);
  const minM1 = BigInt(options.minMember1Lamports ?? MIN_PREFLIGHT_BALANCES.member1Lamports);
  const minM2 = BigInt(options.minMember2Lamports ?? MIN_PREFLIGHT_BALANCES.member2Lamports);
  const minRent = BigInt(options.minRentPayerLamports ?? MIN_PREFLIGHT_BALANCES.rentPayerLamports);

  if (BigInt(balances.vaultLamports) < minVaultSol) {
    throw new CapViolationError(
      "PREFLIGHT_INSUFFICIENT_VAULT_SOL",
      `Vault SOL ${balances.vaultLamports} lamports is below required minimum ${minVaultSol.toString()}`,
    );
  }
  if (!options.skipVaultUsdcMin && BigInt(balances.vaultUsdcRaw) < minVaultUsdc) {
    throw new CapViolationError(
      "PREFLIGHT_INSUFFICIENT_VAULT_USDC",
      `Vault USDC ${balances.vaultUsdcRaw} raw is below required minimum ${minVaultUsdc.toString()}`,
    );
  }
  if (BigInt(balances.member1Lamports) < minM1) {
    throw new CapViolationError(
      "PREFLIGHT_INSUFFICIENT_MEMBER1_SOL",
      `Member 1 SOL ${balances.member1Lamports} lamports is below required minimum ${minM1.toString()}`,
    );
  }
  if (BigInt(balances.member2Lamports) < minM2) {
    throw new CapViolationError(
      "PREFLIGHT_INSUFFICIENT_MEMBER2_SOL",
      `Member 2 SOL ${balances.member2Lamports} lamports is below required minimum ${minM2.toString()}`,
    );
  }
  if (balances.rentPayerLamports !== undefined && BigInt(balances.rentPayerLamports) < minRent) {
    throw new CapViolationError(
      "PREFLIGHT_INSUFFICIENT_RENT_PAYER_SOL",
      `Rent payer SOL ${balances.rentPayerLamports} lamports is below required minimum ${minRent.toString()}`,
    );
  }
}

/**
 * Refuses when any non-stale proposal of the squadron is currently in flight (`draft`, `active`,
 * or `approved`), excluding proposal indexes owned by an actively resuming journal run.
 */
export function assertNoForeignInFlightProposals(
  proposals: readonly Pick<ProposalView, "index" | "status" | "stale">[],
  allowedJournalIndexes: ReadonlySet<U64> = new Set(),
): void {
  const inFlight = proposals.filter(
    (p) =>
      !p.stale &&
      (p.status === "draft" || p.status === "active" || p.status === "approved") &&
      !allowedJournalIndexes.has(p.index),
  );
  if (inFlight.length > 0) {
    const desc = inFlight.map((p) => `#${p.index}(${p.status})`).join(", ");
    throw new CapViolationError(
      "PREFLIGHT_PROPOSAL_IN_FLIGHT",
      `Refusing to start while another proposal is in flight on the rehearsal squadron: ${desc}`,
    );
  }
}

/** Refuses when a fresh run encounters an already-open perp position on the vault. */
export function assertNoUnexpectedOpenPositions(
  positions: readonly PerpPosition[],
  allowOpenPosition: boolean,
): void {
  if (!allowOpenPosition && positions.length > 0) {
    const list = positions.map((p) => `${p.venue}:${p.symbol}:${p.side}:${p.account}`).join(", ");
    throw new CapViolationError(
      "PREFLIGHT_OPEN_POSITION",
      `Refusing fresh run while an open position already exists on the rehearsal vault: ${list}`,
    );
  }
}

/** Formats lamports as an exact 9-decimal SOL string without floats. */
export function formatLamportsToSol(lamports: U64): Exact {
  const n = BigInt(lamports);
  const whole = n / 1_000_000_000n;
  const frac = (n % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

/** Formats raw 6-decimal USDC as an exact decimal string without floats. */
export function formatRawUsdc(raw: U64): Exact {
  const n = BigInt(raw);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}
