import { createHash } from 'node:crypto';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  MessageV0,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import { buildSimulationEnvelope, simulationReason } from '@opensquadron/decode';

export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const R1_MULTISIG = new PublicKey('3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi');
export const R1_VAULT = new PublicKey('72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J');
export const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const SQUADS_PROGRAM_ID = squads.PROGRAM_ID;

// Permanently frozen mainnet ALT (authority === null, active) containing SystemProgram at index 5
// and a non-executable system account at index 64.
export const FROZEN_ALT = new PublicKey('8YdCE6tJAAjwr5jYUQVUKwTMWCKiptTE1u2MRVmt3o7D');
export const ALT_SYSTEM_PROGRAM_INDEX = 5;
export const ALT_DEST_INDEX = 64;
export const ALT_DEST_ADDRESS = new PublicKey('71LDDUQfwuxpGs1BE1CNqQpHF9NdW5NgYrTYLMvNZvBx');

export const DEST_A = PublicKey.findProgramAddressSync(
  [Buffer.from('opensquadron-g-sim-a-v1')],
  SystemProgram.programId,
)[0];
export const DEST_C = PublicKey.findProgramAddressSync(
  [Buffer.from('opensquadron-g-sim-c-v1')],
  SystemProgram.programId,
)[0];

export const ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
];

export const SOL_CAP = 10_000_000n; // 0.01 SOL net outflow cap
export const USDC_CAP = 0n; // 0 USDC net outflow cap
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;
export const CU_LIMIT = 300_000;
export const CU_PRICE_MICRO_LAMPORTS = 10_000; // 300_000 * 10_000 / 1e6 = 3,000 lamports <= 20,000
export const TRANSFER_LAMPORTS = 1_000_000n; // 0.001 SOL
export const TIMELOCK_SECONDS = 45;
export const CONFIG_SET_RENT_COLLECTOR_BYTES = 119;
export const PROPOSAL_SINGLE_MEMBER_BYTES = 166;
export const TIMELOCK_ERROR_CODE = 6021;

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export const stringify = value =>
  `${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2)}\n`;

export function nativeInteger(value) {
  if (typeof value === 'bigint') return value;
  if (!Number.isSafeInteger(value)) throw new Error(`Unsafe native integer: ${String(value)}`);
  return BigInt(value);
}

export function priorityFeeLamports(units = CU_LIMIT, microLamports = CU_PRICE_MICRO_LAMPORTS) {
  return (BigInt(units) * BigInt(microLamports)) / 1_000_000n;
}

export function checkCap(spent, next) {
  const nextSol = BigInt(next.sol);
  const nextUsdc = BigInt(next.usdc);
  if (nextSol < 0n || nextUsdc < 0n) throw new Error('Negative next-send bound');
  if (priorityFeeLamports() > MAX_PRIORITY_FEE_LAMPORTS) {
    throw new Error('PRIORITY_FEE_CAP');
  }
  if (BigInt(spent.sol) + nextSol > SOL_CAP || BigInt(spent.usdc) + nextUsdc > USDC_CAP) {
    throw new Error('SPENDING_CAP');
  }
}

export function assertSame(a, b, label = 'accounts') {
  if (stringify(a) !== stringify(b)) throw new Error(`ENDPOINT_MISMATCH: Stop (${label})`);
}

export const ata = owner => getAssociatedTokenAddressSync(USDC_MINT, owner, true);

export function systemTransferInstruction(from, to, lamports) {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function transactionKeys(tx) {
  const raw = tx.transaction.message.accountKeys.map(k => (typeof k === 'string' ? k : k.pubkey));
  return [
    ...raw,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
}

export function annotateSignature(
  signature,
  programId = SQUADS_PROGRAM_ID.toBase58(),
  signer = RIG.toBase58(),
  expectedError = null,
) {
  return { signature, programId, signer, expectedError };
}

export function buildCaseA({
  vault = R1_VAULT,
  feePayer = RIG,
  recipient = DEST_A,
  amount = TRANSFER_LAMPORTS,
  blockhash = PublicKey.default.toBase58(),
} = {}) {
  const transfer = systemTransferInstruction(vault, recipient, amount);
  const storedMessage = {
    numSigners: 1,
    numWritableSigners: 1,
    numWritableNonSigners: 1,
    accountKeys: [vault, recipient, SystemProgram.programId],
    instructions: [
      {
        programIdIndex: 2,
        accountIndexes: Uint8Array.from([0, 1]),
        data: transfer.data,
      },
    ],
    addressTableLookups: [],
  };
  const envelopeB64 = buildSimulationEnvelope({
    vault: vault.toBase58(),
    feePayer: feePayer.toBase58(),
    message: storedMessage,
    blockhash,
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(envelopeB64, 'base64'));
  const action = {
    kind: 'transfer',
    asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 },
    from: vault.toBase58(),
    to: recipient.toBase58(),
    amount: formatSolAmount(amount),
  };
  return {
    storedMessage,
    envelopeB64,
    action,
    recipient: recipient.toBase58(),
    amountLamports: amount.toString(),
    envelopeBytes: Buffer.from(envelopeB64, 'base64').length,
    requiredSigners: tx.message.staticAccountKeys
      .slice(0, tx.message.header.numRequiredSignatures)
      .map(k => k.toBase58()),
  };
}

export function buildCaseB({
  vault = R1_VAULT,
  feePayer = RIG,
  lookupTable,
  programIndex = ALT_SYSTEM_PROGRAM_INDEX,
  destIndex = ALT_DEST_INDEX,
  amount = TRANSFER_LAMPORTS,
  blockhash = PublicKey.default.toBase58(),
}) {
  if (!(lookupTable instanceof AddressLookupTableAccount)) {
    throw new Error('Expected AddressLookupTableAccount for case (b)');
  }
  const programKey = lookupTable.state.addresses[programIndex];
  const recipient = lookupTable.state.addresses[destIndex];
  if (!programKey || !programKey.equals(SystemProgram.programId)) {
    throw new Error(`ALT index ${programIndex} is not SystemProgram`);
  }
  if (!recipient) {
    throw new Error(`ALT index ${destIndex} is missing`);
  }
  const transfer = systemTransferInstruction(vault, recipient, amount);
  // Squads stored message: static keys contain only the vault; recipient is ALT writable,
  // and SystemProgram (the invoked program) is ALT readonly.
  const storedMessage = {
    numSigners: 1,
    numWritableSigners: 1,
    numWritableNonSigners: 0,
    accountKeys: [vault],
    instructions: [
      {
        programIdIndex: 2,
        accountIndexes: Uint8Array.from([0, 1]),
        data: transfer.data,
      },
    ],
    addressTableLookups: [
      {
        accountKey: lookupTable.key,
        writableIndexes: Uint8Array.from([destIndex]),
        readonlyIndexes: Uint8Array.from([programIndex]),
      },
    ],
  };
  const hoistedB64 = buildSimulationEnvelope({
    vault: vault.toBase58(),
    feePayer: feePayer.toBase58(),
    message: storedMessage,
    lookupTables: [lookupTable],
    blockhash,
  });
  const hoistedTx = VersionedTransaction.deserialize(Buffer.from(hoistedB64, 'base64'));
  const hoistedProgramIndex = hoistedTx.message.staticAccountKeys.findIndex(k =>
    k.equals(SystemProgram.programId),
  );
  if (hoistedProgramIndex < 0) {
    throw new Error('Hoisting envelope did not hoist SystemProgram into staticAccountKeys');
  }
  if (hoistedTx.message.addressTableLookups.length !== 1) {
    throw new Error('Hoisting envelope did not retain lookup table for data account');
  }

  // Control: raw v0 transaction with programIdIndex pointing directly into the ALT (unhoisted).
  const rawMessage = new MessageV0({
    header: {
      numRequiredSignatures: 2,
      numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: 0,
    },
    staticAccountKeys: [feePayer, vault],
    recentBlockhash: blockhash,
    compiledInstructions: [
      {
        programIdIndex: 3, // static=[feePayer, vault], loadedWritable=[dest], loadedReadonly=[SystemProgram]
        accountKeyIndexes: [1, 2],
        data: transfer.data,
      },
    ],
    addressTableLookups: [
      {
        accountKey: lookupTable.key,
        writableIndexes: [destIndex],
        readonlyIndexes: [programIndex],
      },
    ],
  });
  const rawUnhoistedB64 = Buffer.from(new VersionedTransaction(rawMessage).serialize()).toString(
    'base64',
  );
  const action = {
    kind: 'transfer',
    asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 },
    from: vault.toBase58(),
    to: recipient.toBase58(),
    amount: formatSolAmount(amount),
  };
  return {
    storedMessage,
    hoistedB64,
    rawUnhoistedB64,
    action,
    lookupTableKey: lookupTable.key.toBase58(),
    programIndexInAlt: programIndex,
    destIndexInAlt: destIndex,
    recipient: recipient.toBase58(),
    amountLamports: amount.toString(),
    hoistedStaticProgramIndex: hoistedProgramIndex,
    hoistedLookupTableCount: hoistedTx.message.addressTableLookups.length,
    hoistedBytes: Buffer.from(hoistedB64, 'base64').length,
    rawUnhoistedBytes: Buffer.from(rawUnhoistedB64, 'base64').length,
  };
}

export async function buildVerifiedExecuteTransaction({
  multisigPda = R1_MULTISIG,
  transactionIndex,
  member = RIG,
  verifiedAccounts,
  blockhash = PublicKey.default.toBase58(),
  computeUnitLimit = 200_000,
}) {
  const index = BigInt(transactionIndex);
  const txPda = squads.getTransactionPda({ multisigPda, index })[0];
  const proposalPda = squads.getProposalPda({ multisigPda, transactionIndex: index })[0];
  const byKey = new Map(Object.entries(verifiedAccounts));
  const connection = {
    getAccountInfo: async key => {
      const info = byKey.get(key.toBase58());
      if (info === undefined) throw new Error(`Unexpected SDK account read: ${key.toBase58()}`);
      if (!info) return null;
      const lamports = BigInt(info.lamports);
      if (lamports < 0n || lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Account lamports out of safe range for SDK shim: ${info.lamports}`);
      }
      return {
        data: Buffer.from(info.data, 'base64'),
        owner: new PublicKey(info.owner),
        lamports: Number(lamports),
        executable: info.executable,
        rentEpoch: 0,
      };
    },
  };
  const { instruction, lookupTableAccounts } = await squads.instructions.vaultTransactionExecute({
    connection,
    multisigPda,
    transactionIndex: index,
    member,
  });
  const message = new TransactionMessage({
    payerKey: member,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }), instruction],
  }).compileToV0Message(lookupTableAccounts);
  const tx = new VersionedTransaction(message);
  const bytes = tx.serialize();
  const txB64 = Buffer.from(bytes).toString('base64');
  return {
    txPda: txPda.toBase58(),
    proposalPda: proposalPda.toBase58(),
    txB64,
    bytes: bytes.length,
    lookupTableAccounts,
    preparedTx: {
      purpose: 'proposal.execute',
      multisig: multisigPda.toBase58(),
      transactionIndex: index.toString(),
      txB64,
      feePayer: member.toBase58(),
      signers: [member.toBase58()],
    },
  };
}

export function buildAtomicRestoreRentCollectorIxs({
  multisigPda = R1_MULTISIG,
  vault = R1_VAULT,
  rig = RIG,
  vaultTxIndex,
  configTxIndex,
  exactConfigRentLamports,
}) {
  const idxVault = BigInt(vaultTxIndex);
  const idxConfig = BigInt(configTxIndex);
  const vaultTxPda = squads.getTransactionPda({ multisigPda, index: idxVault })[0];
  const vaultPropPda = squads.getProposalPda({ multisigPda, transactionIndex: idxVault })[0];
  const innerMessage = new TransactionMessage({
    payerKey: vault,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [systemTransferInstruction(vault, rig, exactConfigRentLamports)],
  });
  const executeVaultIx = squads.generated.createVaultTransactionExecuteInstruction({
    multisig: multisigPda,
    proposal: vaultPropPda,
    transaction: vaultTxPda,
    member: rig,
    anchorRemainingAccounts: [
      { pubkey: vault, isWritable: true, isSigner: false },
      { pubkey: rig, isWritable: true, isSigner: false },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false },
    ],
  });
  return [
    squads.instructions.vaultTransactionCreate({
      multisigPda,
      transactionIndex: idxVault,
      creator: rig,
      vaultIndex: 0,
      ephemeralSigners: 0,
      transactionMessage: innerMessage,
    }),
    squads.instructions.proposalCreate({
      multisigPda,
      transactionIndex: idxVault,
      creator: rig,
    }),
    squads.instructions.proposalApprove({
      multisigPda,
      transactionIndex: idxVault,
      member: rig,
    }),
    executeVaultIx,
    squads.instructions.vaultTransactionAccountsClose({
      multisigPda,
      transactionIndex: idxVault,
      rentCollector: rig,
    }),
    squads.instructions.configTransactionCreate({
      multisigPda,
      transactionIndex: idxConfig,
      creator: rig,
      actions: [{ __kind: 'SetRentCollector', newRentCollector: vault }],
    }),
    squads.instructions.proposalCreate({
      multisigPda,
      transactionIndex: idxConfig,
      creator: rig,
    }),
    squads.instructions.proposalApprove({
      multisigPda,
      transactionIndex: idxConfig,
      member: rig,
    }),
    squads.instructions.configTransactionExecute({
      multisigPda,
      transactionIndex: idxConfig,
      member: rig,
    }),
    squads.instructions.configTransactionAccountsClose({
      multisigPda,
      transactionIndex: idxConfig,
      rentCollector: vault,
    }),
  ];
}

export function parseTimeLockNotReleased(simValue) {
  if (!simValue || simValue.err === null || simValue.err === undefined) {
    return { matched: false, reason: 'simulation succeeded instead of failing with TimeLockNotReleased' };
  }
  const errObj = simValue.err;
  const instErr = errObj && typeof errObj === 'object' ? errObj.InstructionError : null;
  const customCode =
    Array.isArray(instErr) &&
    Number.isInteger(instErr[0]) &&
    instErr[1] &&
    typeof instErr[1] === 'object' &&
    typeof instErr[1].Custom === 'number'
      ? instErr[1].Custom
      : null;
  const logs = Array.isArray(simValue.logs) ? simValue.logs : [];
  const stack = [];
  let squadsAnchorLog = false;
  let squadsFailedCode = false;
  const squadsId = SQUADS_PROGRAM_ID.toBase58();
  for (const line of logs) {
    const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      stack.push(invoke[1]);
      continue;
    }
    if (
      stack.at(-1) === squadsId &&
      line.includes('Error Code: TimeLockNotReleased.') &&
      line.includes(`Error Number: ${TIMELOCK_ERROR_CODE}.`)
    ) {
      squadsAnchorLog = true;
    }
    const failed = /^Program (\S+) failed: custom program error: (0x[0-9a-f]+|[0-9]+)$/i.exec(line);
    if (failed && failed[1] === squadsId && Number(failed[2]) === TIMELOCK_ERROR_CODE) {
      squadsFailedCode = true;
    }
    if (/^Program \S+ (?:success|failed:)/.test(line)) {
      stack.pop();
    }
  }
  const decodeReason = simulationReason({
    err: JSON.stringify(errObj),
    logs,
  });
  const matched =
    customCode === TIMELOCK_ERROR_CODE &&
    squadsAnchorLog &&
    squadsFailedCode &&
    decodeReason === 'locked';
  return {
    matched,
    customCode,
    squadsAnchorLog,
    squadsFailedCode,
    decodeReason,
  };
}

export function formatSolAmount(lamports) {
  const n = BigInt(lamports);
  const whole = n / 1_000_000_000n;
  const frac = (n % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function formatDiffCheck({ beforeVault, afterVault, beforeDest, afterDest, amount }) {
  const expected = BigInt(amount);
  const vaultBefore = BigInt(beforeVault);
  const vaultAfter = BigInt(afterVault);
  const destBefore = BigInt(beforeDest);
  const destAfter = BigInt(afterDest);
  const vaultDelta = vaultAfter - vaultBefore;
  const destDelta = destAfter - destBefore;
  return {
    expectedLamports: expected.toString(),
    vaultBefore: vaultBefore.toString(),
    vaultAfter: vaultAfter.toString(),
    vaultDelta: vaultDelta.toString(),
    destBefore: destBefore.toString(),
    destAfter: destAfter.toString(),
    destDelta: destDelta.toString(),
    exactMatch: vaultDelta === -expected && destDelta === expected,
  };
}
