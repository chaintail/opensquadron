/**
 * Typed refusals. Every check in this package ends in either a checked transaction or exactly one
 * refusal with a code from `TX_REFUSAL_CODES`. Codes are stable: apps, tests and the Kotlin and Swift
 * verifiers compare them by name.
 */

import { TX_REFUSAL_CODES, type TxRefusalCode } from "@opensquadron/contracts";

// The code list is the shared contract (packages/contracts, core v1.2); this package keeps the sentences.
export { TX_REFUSAL_CODES };
export type { TxRefusalCode };

export interface TxRefusal {
  code: TxRefusalCode;
  message: string;
  /** Position of the outer instruction the refusal is about, when there is one. */
  instruction?: number;
  /** What was found, in plain words, for logs and the detail panel. */
  detail?: string;
}

export const TX_REFUSAL_MESSAGES: Record<TxRefusalCode, string> = {
  malformed: "The transaction bytes do not decode as a Solana transaction.",
  trailingBytes: "The transaction carries bytes after its message.",
  notCanonical: "The transaction bytes are not in canonical form.",
  unsupportedVersion: "The transaction uses a message version other than legacy or v0.",
  tooLarge: "The transaction is larger than 1,232 bytes.",
  wrongFeePayer: "The fee payer is not the connected key.",
  unexpectedSigner: "The transaction asks for a signature from a key other than the connected key.",
  unexpectedSignature: "The transaction arrives with a signature that only the create key may carry.",
  declarationMismatch: "The transaction does not match what was shown, or what it declares about itself.",
  instructionNotAllowed: "The transaction holds an instruction outside the allow-list for this action.",
  unknownSquadsInstruction: "The transaction holds a Squads instruction this app does not know.",
  squadsInstructionNotAllowed: "The transaction holds a Squads instruction the chosen action does not use.",
  squadsInstructionOrder: "The Squads instructions of the chosen action are missing, repeated or out of order.",
  computeBudgetMismatch: "The compute budget instructions do not match the declared limits.",
  priorityFeeTooHigh: "The priority fee is above the allowed maximum.",
  preludeNotAllowed: "A venue prelude is only allowed before a vault execute.",
  preludeTouchesSigner: "A venue prelude instruction names the signing key.",
  lookupTableNotAllowed: "An account is loaded from a lookup table where that is not allowed, or from a table the device did not read.",
  wrongMultisig: "The transaction addresses a different multisig.",
  wrongTransactionIndex: "The transaction addresses a different transaction index.",
  wrongPda: "A Squads account or vault does not match the one derived on this device from what was shown.",
  wrongMember: "The member, creator or rent payer is not the connected key.",
  wrongAccount: "A program or account in the transaction is not the expected one, is unused, or is not writable where the program writes it.",
  instructionDataMalformed: "A Squads instruction's data does not decode exactly.",
  innerMessageMalformed: "The complete proposed vault message is missing or does not decode exactly.",
  innerSignerNotVault: "The proposed vault message needs a signature from a key other than the vault or its ephemeral signers.",
  signerInRemainingAccounts: "The execute passes the signing key to the proposed instructions.",
  controlledMultisig: "The new multisig would have a config authority that changes it without a vote.",
  agentPurposeForbidden: "An agent key may only create vault proposals and write their buffers.",
  agentVoteForbidden: "An agent key may not approve, reject or cancel.",
  agentExecuteForbidden: "An agent key may not execute.",
  agentConfigForbidden: "An agent key may not propose or make a configuration change.",
  agentInstructionForbidden: "An agent transaction holds an instruction outside the proposal-only list.",
  agentInnerSquadsCall: "An agent proposal may not call the Squads program from inside the vault.",
};

export class TxRefusedError extends Error {
  readonly refusal: TxRefusal;
  constructor(refusal: TxRefusal) {
    super(refusal.detail ? `${refusal.code}: ${refusal.message} ${refusal.detail}` : `${refusal.code}: ${refusal.message}`);
    this.name = "TxRefusedError";
    this.refusal = refusal;
  }
}

export function refusal(code: TxRefusalCode, detail?: string, instruction?: number): TxRefusal {
  const r: TxRefusal = { code, message: TX_REFUSAL_MESSAGES[code] };
  if (instruction !== undefined) r.instruction = instruction;
  if (detail !== undefined) r.detail = detail;
  return r;
}

export function refuse(code: TxRefusalCode, detail?: string, instruction?: number): never {
  throw new TxRefusedError(refusal(code, detail, instruction));
}

export function isTxRefusedError(e: unknown): e is TxRefusedError {
  return e instanceof TxRefusedError;
}
