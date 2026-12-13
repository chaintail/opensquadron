/**
 * @opensquadron/txcheck: verifyPrepared and the agent's proposal-only guard.
 *
 * Other packages import this package by name, never by deep path.
 */
export { verifyPrepared, assertPrepared, decodePreparedTx, allowedSquadsInstructions, DEFAULT_MAX_PRIORITY_FEE_LAMPORTS } from "./verify.ts";
export type { SignAction, SignIntent, VerifyOptions, CheckedTx, CheckedSquadsInstruction, TxCheckResult } from "./verify.ts";
export { assertProposalOnly, checkProposalOnly, resolveVaultMessageKeys, AGENT_PURPOSES, AGENT_ACTIONS, AGENT_SQUADS_INSTRUCTIONS } from "./guard.ts";
export { SIGN_ACTIONS, SIGN_ACTION_PURPOSES } from "@opensquadron/contracts";
export { decodeTransactionAccount, decodeTransactionBuffer, ACCOUNT_DISCRIMINATORS } from "./accounts.ts";
export type { TransactionAccount, TransactionBufferAccount } from "./accounts.ts";
export { decodeBatchStopAccount, isBatchAccount } from "./batch.ts";
export type { BatchStopAccount } from "./batch.ts";
export { sha256Hex } from "./sha256.ts";
export { TX_REFUSAL_CODES, TX_REFUSAL_MESSAGES, TxRefusedError, isTxRefusedError } from "./refusal.ts";
export type { TxRefusal, TxRefusalCode } from "./refusal.ts";
export {
  SQUADS_PROGRAM_ID,
  SQUADS_DISCRIMINATORS,
  PRELUDE_PROGRAMS,
  squadsInstructionName,
  decodeVaultMessage,
  encodeVaultMessage,
  programConfigPda,
  multisigPda,
  vaultPda,
  transactionPda,
  proposalPda,
  ephemeralSignerPda,
  transactionBufferPda,
} from "./squads.ts";
export type { SquadsInstructionName, VaultMessage, ConfigActionArgs } from "./squads.ts";
export { PACKET_DATA_SIZE, parseTransaction } from "./wire.ts";
export type { ParsedMessage, ParsedTransaction } from "./wire.ts";
