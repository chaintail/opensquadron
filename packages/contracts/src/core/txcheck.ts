/**
 * Transaction check contract (contracts core v1.1). The refusal codes and the signatures of
 * `verifyPrepared` and `assertProposalOnly` as `packages/txcheck` implements them, so the web, Android
 * and iOS verifiers share one list of codes and one result shape.
 *
 * The codes are stable and compared by name. Their order is the order of `packages/txcheck`; the
 * sentence for each code stays in that package as `TX_REFUSAL_MESSAGES`.
 */
import { z } from "zod";
import type { Address, U64 } from "./base.ts";
import type { PreparedTx, PreparedTxPurpose } from "./squads.ts";

// ---- runtime constants ----

export const TX_REFUSAL_CODES = [
  // bytes
  "malformed",
  "trailingBytes",
  "notCanonical",
  "unsupportedVersion",
  "tooLarge",
  // keys and signatures
  "wrongFeePayer",
  "unexpectedSigner",
  "unexpectedSignature",
  "declarationMismatch",
  // instruction allow-list
  "instructionNotAllowed",
  "unknownSquadsInstruction",
  "squadsInstructionNotAllowed",
  "squadsInstructionOrder",
  "computeBudgetMismatch",
  "priorityFeeTooHigh",
  "preludeNotAllowed",
  "preludeTouchesSigner",
  "lookupTableNotAllowed",
  // Squads accounts and arguments
  "wrongMultisig",
  "wrongTransactionIndex",
  "wrongPda",
  "wrongMember",
  "wrongAccount",
  "instructionDataMalformed",
  "innerMessageMalformed",
  "innerSignerNotVault",
  "signerInRemainingAccounts",
  "controlledMultisig",
  // agent proposal-only guard
  "agentPurposeForbidden",
  "agentVoteForbidden",
  "agentExecuteForbidden",
  "agentConfigForbidden",
  "agentInstructionForbidden",
  "agentInnerSquadsCall",
] as const;

/** Purposes an agent key may sign under `assertProposalOnly`. */
export const AGENT_TX_PURPOSES = ["proposal.create", "buffer.step"] as const satisfies readonly PreparedTxPurpose[];

// ---- types ----

export type TxRefusalCode = (typeof TX_REFUSAL_CODES)[number];

/** One typed refusal. Every check ends in a checked transaction or exactly one refusal. */
export interface TxRefusal {
  code: TxRefusalCode;
  message: string;
  /** Position of the outer instruction the refusal is about, when there is one. */
  instruction?: number;
  /** What was found, in plain words, for logs and the detail panel. */
  detail?: string;
}

export interface VerifyOptions {
  /** Facts the device knows on its own (from its route, its two-endpoint read or its build call). */
  expect?: {
    multisig?: Address;
    transactionIndex?: U64;
    purpose?: PreparedTxPurpose;
  };
  /** Ceiling on compute unit price times compute unit limit, in lamports. */
  maxPriorityFeeLamports?: bigint;
}

/**
 * The part of a checked transaction every verifier reports. `packages/txcheck` returns its own
 * `CheckedTx`, which carries these fields plus the parsed message and the decoded Squads arguments.
 */
export interface CheckedTxSummary {
  purpose: PreparedTxPurpose;
  bytes: Uint8Array;
  size: number;
  version: "legacy" | 0;
  feePayer: Address;
  signers: Address[];
  /** Squads instructions in message order, with their named accounts. */
  squads: { index: number; name: string; accounts: Record<string, Address> }[];
  prelude: { index: number; programId: Address }[];
  computeBudget: {
    unitLimit?: number;
    unitPriceMicroLamports?: U64;
    heapBytes?: number;
    loadedAccountsDataSizeLimit?: number;
    /** Worst-case priority fee in lamports, rounded up. */
    priorityFeeLamports: U64;
  };
}

export type TxCheckResult<Checked = CheckedTxSummary> = { ok: true; tx: Checked } | { ok: false; refusal: TxRefusal };

/** The error `assertPrepared` and `assertProposalOnly` throw: `name` is `"TxRefusedError"`. */
export interface TxRefusedErrorLike extends Error {
  readonly refusal: TxRefusal;
}

/** `verifyPrepared(prepared, connectedKey, options)`: never throws. */
export type VerifyPrepared<Checked = CheckedTxSummary> = (prepared: PreparedTx, connectedKey: Address, options?: VerifyOptions) => TxCheckResult<Checked>;
/** `assertPrepared(prepared, connectedKey, options)`: as `VerifyPrepared`, throws a `TxRefusedErrorLike`. */
export type AssertPrepared<Checked = CheckedTxSummary> = (prepared: PreparedTx, connectedKey: Address, options?: VerifyOptions) => Checked;
/** `checkProposalOnly(prepared, agentKey, options)`: the agent guard as a result; never throws. */
export type CheckProposalOnly<Checked = CheckedTxSummary> = (prepared: PreparedTx, agentKey: Address, options?: VerifyOptions) => TxCheckResult<Checked>;
/** `assertProposalOnly(prepared, agentKey, options)`: throws a `TxRefusedErrorLike` unless the transaction only proposes. */
export type AssertProposalOnly<Checked = CheckedTxSummary> = (prepared: PreparedTx, agentKey: Address, options?: VerifyOptions) => Checked;

/** The four entry points a transaction verifier exposes. */
export interface TxVerifier<Checked = CheckedTxSummary> {
  verifyPrepared: VerifyPrepared<Checked>;
  assertPrepared: AssertPrepared<Checked>;
  checkProposalOnly: CheckProposalOnly<Checked>;
  assertProposalOnly: AssertProposalOnly<Checked>;
}

// ---- schemas (the data shapes only) ----

export const TxRefusalCodeSchema = z.enum(TX_REFUSAL_CODES);
export const TxRefusalSchema = z.object({
  code: TxRefusalCodeSchema,
  message: z.string(),
  instruction: z.int().nonnegative().optional(),
  detail: z.string().optional(),
});
