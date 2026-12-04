export const signature = '2'.repeat(88);
export const absentSignature = '1'.repeat(64);
export const programId = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
export const signer = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const other = '11111111111111111111111111111111';
export const failure = { InstructionError: [0, { Custom: 6000 }] };
export function entry(overrides = {}) {
  return { signature, programId, signer, expectedError: null, location: 'proof/cut3/core/refusals.json#/0', ...overrides };
}
export function transaction(error = null) {
  return { slot: 123, transaction: { signatures: [signature], message: {
    accountKeys: [{ pubkey: signer, signer: true }, { pubkey: programId, signer: false }],
    instructions: [{ programId }],
  } }, meta: { err: error, innerInstructions: [], logMessages: [
    `Program ${programId} invoke [1]`,
    'Program log: AnchorError caused by account: member. Error Code: Unauthorized. Error Number: 6000. Error Message: Unauthorized.',
    `Program ${programId} failed: custom program error: 0x1770`,
  ] } };
}
export function status(err = null) { return { slot: 123, confirmationStatus: 'finalized', err }; }
