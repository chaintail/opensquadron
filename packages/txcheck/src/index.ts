/**
 * @opensquadron/txcheck: verifyPrepared and the agent's proposal-only guard.
 *
 * Other packages import this package by name, never by deep path.
 */
export { verifyPrepared, assertPrepared, decodePreparedTx, allowedSquadsInstructions, DEFAULT_MAX_PRIORITY_FEE_LAMPORTS } from "./verify.ts";
export type { VerifyOptions, CheckedTx, CheckedSquadsInstruction, TxCheckResult } from "./verify.ts";
export { assertProposalOnly, checkProposalOnly, AGENT_PURPOSES, AGENT_SQUADS_INSTRUCTIONS } from "./guard.ts";
export { TX_REFUSAL_CODES, TX_REFUSAL_MESSAGES, TxRefusedError, isTxRefusedError } from "./refusal.ts";
export type { TxRefusal, TxRefusalCode } from "./refusal.ts";
export {
  SQUADS_PROGRAM_ID,
  SQUADS_DISCRIMINATORS,
  squadsInstructionName,
  decodeVaultMessage,
  programConfigPda,
  multisigPda,
  vaultPda,
  transactionPda,
  proposalPda,
  ephemeralSignerPda,
  transactionBufferPda,
} from "./squads.ts";
export type { SquadsInstructionName, VaultMessage } from "./squads.ts";
export { PACKET_DATA_SIZE, parseTransaction } from "./wire.ts";
export type { ParsedMessage, ParsedTransaction } from "./wire.ts";
