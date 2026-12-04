/**
 * Transaction check contract (contracts core v1.2). The refusal codes and the signatures of
 * `verifyPrepared` and `assertProposalOnly` as `packages/txcheck` implements them, so the web, Android
 * and iOS verifiers share one list of codes, one intent shape and one result shape.
 *
 * The codes are stable and compared by name. Their order is the order of `packages/txcheck`; the
 * sentence for each code stays in that package as `TX_REFUSAL_MESSAGES`.
 *
 * v1.2: every check is bound to a `SignIntent`, what the person was shown. The intent is a required
 * argument and nothing in it may be taken from the `PreparedTx` it checks.
 */
import { z } from "zod";
import { AddressSchema, U64Schema } from "./base.ts";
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

/**
 * What a person can choose on screen (v1.2). Each action has one `PreparedTxPurpose` and one sequence
 * of Squads instructions; an approval or an execute is never part of an action that does not name it.
 *
 * - `squadron.create`: `multisig_create_v2`.
 * - `vault.create`, `vault.createAndApprove`: `vault_transaction_create` (or `_from_buffer`), `proposal_create`
 *   (not a draft), and for the second, `proposal_approve`.
 * - `config.create`, `config.createAndApprove`: `config_transaction_create`, `proposal_create`, and for the second, `proposal_approve`.
 * - `buffer.write`: one `transaction_buffer_create` or `transaction_buffer_extend` of a buffered vault message.
 * - `approve`, `reject`, `cancel`: `proposal_approve`, `proposal_reject`, `proposal_cancel_v2`.
 * - `approveAndExecute`: `proposal_approve` then the execute of the transaction's kind.
 * - `execute`: `vault_transaction_execute` or `config_transaction_execute`, by the transaction's kind.
 * - `close`: `vault_transaction_accounts_close` or `config_transaction_accounts_close`, by the transaction's kind.
 * - `buffer.close`: `transaction_buffer_close`.
 */
export const SIGN_ACTIONS = [
  "squadron.create",
  "vault.create",
  "vault.createAndApprove",
  "config.create",
  "config.createAndApprove",
  "buffer.write",
  "approve",
  "reject",
  "cancel",
  "approveAndExecute",
  "execute",
  "close",
  "buffer.close",
] as const;

/** Actions an agent key may sign under `assertProposalOnly` (v1.2). */
export const AGENT_SIGN_ACTIONS = ["vault.create", "buffer.write"] as const satisfies readonly (typeof SIGN_ACTIONS)[number][];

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

export type SignAction = (typeof SIGN_ACTIONS)[number];

/** The purpose of the `PreparedTx` each action produces. */
export const SIGN_ACTION_PURPOSES: Readonly<Record<SignAction, PreparedTxPurpose>> = {
  "squadron.create": "squadron.create",
  "vault.create": "proposal.create",
  "vault.createAndApprove": "proposal.create",
  "config.create": "proposal.create",
  "config.createAndApprove": "proposal.create",
  "buffer.write": "buffer.step",
  approve: "proposal.vote",
  reject: "proposal.vote",
  cancel: "proposal.vote",
  approveAndExecute: "proposal.vote",
  execute: "proposal.execute",
  close: "accounts.close",
  "buffer.close": "accounts.close",
};

/**
 * What the person was shown (v1.2): the second argument a verifier needs besides the bytes. Every field
 * comes from the device's own route, its two-endpoint read or the payload it rendered, never from the
 * `PreparedTx` under check.
 *
 * `payloadHash` is the lowercase hex SHA-256 of the payload the person saw:
 * - a vault transaction (every vault action, and votes, executes and closes of a vault proposal): the
 *   vault message in the compact encoding `vault_transaction_create` carries (for the buffer path, the
 *   complete buffer);
 * - a config transaction (`config.*`, and votes, executes and closes of a config proposal): the Borsh
 *   `Vec<ConfigAction>` (u32 count, then the actions) that `config_transaction_create` carries and the
 *   ConfigTransaction account stores;
 * - `squadron.create`: the `multisig_create_v2` arguments without the memo (config authority option,
 *   threshold, members, time lock, rent collector option);
 * - `buffer.close`: the buffer's final hash, which is the hash of its complete vault message.
 */
export interface SignIntent {
  action: SignAction;
  multisig: Address;
  /** The vault the payload runs as. Null for `squadron.create` and for config transactions. */
  vaultIndex: number | null;
  /** Null for `squadron.create` and `buffer.close`; for `buffer.write`, the index the message will be created at. */
  transactionIndex: U64 | null;
  payloadHash: string;
}

/**
 * What the device read or built itself and the check needs to resolve the full payload (v1.2). Never
 * taken from the `PreparedTx`. A check that needs an item it is not given refuses.
 */
export interface VerifyOptions {
  /** The complete vault message (compact encoding) the device built: required by `buffer.write`. */
  vaultMessage?: Uint8Array;
  /** The VaultTransaction or ConfigTransaction account at the intent's index, from the two-endpoint read: required by votes, executes and `close`. */
  transactionAccount?: Uint8Array;
  /** The TransactionBuffer account, from the two-endpoint read: required by a create from a buffer and by `buffer.close`. */
  transactionBuffer?: Uint8Array;
  /** Lookup table contents from the two-endpoint read, by table address: required by the agent guard when a vault message loads accounts from tables. */
  lookupTables?: Readonly<Record<Address, readonly Address[]>>;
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

/** `verifyPrepared(prepared, connectedKey, intent, options)`: never throws. The intent is required. */
export type VerifyPrepared<Checked = CheckedTxSummary> = (prepared: PreparedTx, connectedKey: Address, intent: SignIntent, options?: VerifyOptions) => TxCheckResult<Checked>;
/** `assertPrepared(prepared, connectedKey, intent, options)`: as `VerifyPrepared`, throws a `TxRefusedErrorLike`. */
export type AssertPrepared<Checked = CheckedTxSummary> = (prepared: PreparedTx, connectedKey: Address, intent: SignIntent, options?: VerifyOptions) => Checked;
/** `checkProposalOnly(prepared, agentKey, intent, options)`: the agent guard as a result; never throws. */
export type CheckProposalOnly<Checked = CheckedTxSummary> = (prepared: PreparedTx, agentKey: Address, intent: SignIntent, options?: VerifyOptions) => TxCheckResult<Checked>;
/** `assertProposalOnly(prepared, agentKey, intent, options)`: throws a `TxRefusedErrorLike` unless the transaction only proposes what the intent names. */
export type AssertProposalOnly<Checked = CheckedTxSummary> = (prepared: PreparedTx, agentKey: Address, intent: SignIntent, options?: VerifyOptions) => Checked;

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
/** v1.2. Not yet in `CORE_SCHEMAS`: registering it (and generating its JSON Schema) is a registry change. */
export const SignActionSchema = z.enum(SIGN_ACTIONS);
/** v1.2. Not yet in `CORE_SCHEMAS`, as `SignActionSchema`. */
export const SignIntentSchema = z.object({
  action: SignActionSchema,
  multisig: AddressSchema,
  vaultIndex: z.int().min(0).max(255).nullable(),
  transactionIndex: U64Schema.nullable(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
});
