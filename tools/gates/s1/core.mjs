import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import * as squads from '@sqds/multisig';

export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const R1_MULTISIG = new PublicKey('3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi');
export const R1_VAULT = new PublicKey('72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J');
export const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');
export const JUPITER_AGG_PROGRAM = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
export const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

export const R1_USDC_ATA = getAssociatedTokenAddressSync(USDC_MINT, R1_VAULT, true);
export const R1_WSOL_ATA = getAssociatedTokenAddressSync(WSOL_MINT, R1_VAULT, true);
export const RIG_USDC_ATA = getAssociatedTokenAddressSync(USDC_MINT, RIG, false);
export const RIG_WSOL_ATA = getAssociatedTokenAddressSync(WSOL_MINT, RIG, false);

export const ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
];

export const SOL_CAP = 20_000_000n;
export const USDC_CAP = 2_500_000n;
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;
export const SWAP_AMOUNT_USDC = 2_000_000n;
export const HEAP_FRAME_BYTES = 262_144;
export const PACKET_BYTES = 1232;
export const MAX_BUFFER_BYTES = 10_128;
export const MAX_TX_ACCOUNTS = 64;

export const JITO_TIP_ACCOUNTS = new Set([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);

export const TIP_PROGRAMS = new Set([
  'T1pyyaTNZsKv2WcRAB8oVnk93mLJw2XzjtVYqCsaHqt',
  'jitodontfront111111111111111111111111111111',
]);

const NON_DEX_PROGRAMS = new Set([
  JUPITER_AGG_PROGRAM.toBase58(),
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  SystemProgram.programId.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
  squads.PROGRAM_ID.toBase58(),
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const stringify = (value) =>
  `${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2)}\n`;

export function nativeInteger(n) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    throw new Error(`Unsafe native integer: ${String(n)}`);
  }
  return BigInt(n);
}

export function assertSame(a, b, label = 'endpoint read') {
  if (stringify(a) !== stringify(b)) {
    throw new Error(`ENDPOINT_MISMATCH: Stop (${label})`);
  }
}

export function checkCap(spent, next) {
  const nextSol = BigInt(next.sol);
  const nextUsdc = BigInt(next.usdc);
  if (nextSol < 0n || nextUsdc < 0n) {
    throw new Error('Negative next-send bound');
  }
  if (BigInt(spent.sol) + nextSol > SOL_CAP || BigInt(spent.usdc) + nextUsdc > USDC_CAP) {
    throw new Error(
      `SPENDING_CAP: spent=(${spent.sol} lamports, ${spent.usdc} usdc) + next=(${nextSol}, ${nextUsdc}) exceeds (${SOL_CAP}, ${USDC_CAP})`,
    );
  }
}

export function priorityFeeLamports(units, microLamports) {
  const u = BigInt(units);
  const p = BigInt(microLamports);
  if (u <= 0n || p < 0n) throw new Error('Invalid compute budget parameters');
  const fee = (u * p + 999_999n) / 1_000_000n;
  if (fee > MAX_PRIORITY_FEE_LAMPORTS) {
    throw new Error(`PRIORITY_FEE_CAP: ${fee} > ${MAX_PRIORITY_FEE_LAMPORTS} lamports`);
  }
  return fee;
}

export function loadS0Config(path = 'proof/gates/s0.json') {
  const raw = readFileSync(path);
  const doc = JSON.parse(raw.toString('utf8'));
  if (!doc.host || !doc.quote_path || !doc.swap_instructions_path) {
    throw new Error('proof/gates/s0.json missing required endpoint fields');
  }
  if (doc.key_needed !== false) {
    throw new Error('proof/gates/s0.json reports a Jupiter API key is needed');
  }
  if (doc.off_curve_user_accepted !== true) {
    throw new Error('proof/gates/s0.json reports off-curve user not accepted');
  }
  return {
    path,
    sha256: hash(raw),
    host: doc.host,
    quotePath: doc.quote_path,
    swapInstructionsPath: doc.swap_instructions_path,
    keyNeeded: doc.key_needed,
    baseUrl: `https://${doc.host}`,
  };
}

export function loadRigR1Config(path = 'proof/rig.json') {
  const raw = readFileSync(path);
  const doc = JSON.parse(raw.toString('utf8'));
  const r1 = (doc.squadrons ?? []).find((s) => s.name === 'R1');
  if (!r1) throw new Error('R1 squadron not found in proof/rig.json');
  if (
    doc.rig !== RIG.toBase58() ||
    r1.multisig !== R1_MULTISIG.toBase58() ||
    r1.vault !== R1_VAULT.toBase58() ||
    r1.usdcTokenAccount !== R1_USDC_ATA.toBase58()
  ) {
    throw new Error('proof/rig.json R1 addresses disagree with pinned constants');
  }
  return {
    path,
    sha256: hash(raw),
    rig: doc.rig,
    multisig: r1.multisig,
    vault: r1.vault,
    usdcTokenAccount: r1.usdcTokenAccount,
  };
}

export function toTransactionInstruction(raw) {
  return new TransactionInstruction({
    programId: new PublicKey(raw.programId),
    keys: raw.accounts.map((a) => ({
      pubkey: new PublicKey(a.pubkey),
      isSigner: Boolean(a.isSigner),
      isWritable: Boolean(a.isWritable),
    })),
    data: Buffer.from(raw.data, 'base64'),
  });
}

export function serializeInstruction(ix) {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: Boolean(k.isSigner),
      isWritable: Boolean(k.isWritable),
    })),
    data: Buffer.from(ix.data).toString('base64'),
  };
}

export function deserializeInstruction(record) {
  return new TransactionInstruction({
    programId: new PublicKey(record.programId),
    keys: record.keys.map((k) => ({
      pubkey: new PublicKey(k.pubkey),
      isSigner: Boolean(k.isSigner),
      isWritable: Boolean(k.isWritable),
    })),
    data: Buffer.from(record.data, 'base64'),
  });
}

function isSystemTransfer(raw) {
  if (raw.programId !== SystemProgram.programId.toBase58()) return false;
  const data = Buffer.from(raw.data, 'base64');
  return data.length === 12 && data.readUInt32LE(0) === 2;
}

function isTipInstruction(raw, inOtherSection) {
  if (TIP_PROGRAMS.has(raw.programId)) return true;
  if (isSystemTransfer(raw)) {
    const dest = raw.accounts?.[1]?.pubkey;
    if (dest && JITO_TIP_ACCOUNTS.has(dest)) return true;
    if (inOtherSection) return true;
  }
  if ((raw.accounts ?? []).some((a) => JITO_TIP_ACCOUNTS.has(a.pubkey))) return true;
  return false;
}

export function stripSwapInstructions(
  swapResponse,
  { expectedUser, expectedWsolAta = null, allowUserWrapSol = false } = {},
) {
  const strippedProgramIds = [];
  const strippedAccounts = [];
  let computeBudgetCount = 0;
  let tipCount = 0;

  const inspect = (raw, role) => {
    if (!raw) return null;
    if (raw.programId === ComputeBudgetProgram.programId.toBase58()) {
      computeBudgetCount++;
      strippedProgramIds.push(raw.programId);
      return null;
    }
    if (isTipInstruction(raw, role === 'other')) {
      tipCount++;
      strippedProgramIds.push(raw.programId);
      const dest = raw.accounts?.[1]?.pubkey;
      if (dest) strippedAccounts.push(dest);
      return null;
    }
    return raw;
  };

  for (const raw of swapResponse.computeBudgetInstructions ?? []) {
    const kept = inspect(raw, 'computeBudget');
    if (kept) {
      throw new Error(`Unexpected non-compute-budget instruction in computeBudgetInstructions: ${kept.programId}`);
    }
  }

  const keptWithRoles = [];
  const pushKept = (raw, role) => {
    const kept = inspect(raw, role);
    if (kept) keptWithRoles.push({ role, raw: kept });
  };

  if (swapResponse.tokenLedgerInstruction) {
    pushKept(swapResponse.tokenLedgerInstruction, 'tokenLedger');
  }
  for (const raw of swapResponse.setupInstructions ?? []) {
    pushKept(raw, 'setup');
  }
  if (!swapResponse.swapInstruction) {
    throw new Error('Jupiter swap-instructions response missing swapInstruction');
  }
  pushKept(swapResponse.swapInstruction, 'swap');
  if (swapResponse.cleanupInstruction) {
    pushKept(swapResponse.cleanupInstruction, 'cleanup');
  }
  for (const raw of swapResponse.otherInstructions ?? []) {
    const kept = inspect(raw, 'other');
    if (kept) {
      throw new Error(`Refusing unexpected instruction in otherInstructions: ${kept.programId}`);
    }
  }

  const swapEntry = keptWithRoles.find((e) => e.role === 'swap');
  if (!swapEntry || swapEntry.raw.programId !== JUPITER_AGG_PROGRAM.toBase58()) {
    throw new Error(`Expected Jupiter swap instruction, got ${swapEntry?.raw?.programId ?? 'none'}`);
  }

  const userStr = expectedUser ? String(expectedUser) : null;
  const wsolAtaStr = expectedWsolAta ? String(expectedWsolAta) : null;

  for (const { role, raw } of keptWithRoles) {
    if (raw.programId === ComputeBudgetProgram.programId.toBase58()) {
      throw new Error('ComputeBudget instruction survived stripping');
    }
    if (userStr) {
      for (const acc of raw.accounts ?? []) {
        if (acc.isSigner && acc.pubkey !== userStr) {
          throw new Error(`Unexpected signer ${acc.pubkey} in ${role} instruction (${raw.programId})`);
        }
      }
    }
    if (wsolAtaStr && role === 'setup') {
      if (raw.programId === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
        const createdAta = raw.accounts?.[1]?.pubkey;
        const mint = raw.accounts?.[3]?.pubkey;
        if (createdAta !== wsolAtaStr || mint !== WSOL_MINT.toBase58()) {
          throw new Error(`Unexpected setup ATA creation for mint=${mint} ata=${createdAta}`);
        }
      } else if (allowUserWrapSol) {
        const isWrapTransfer =
          isSystemTransfer(raw) && raw.accounts?.[0]?.pubkey === userStr && raw.accounts?.[1]?.pubkey === wsolAtaStr;
        const isSyncNative =
          raw.programId === TOKEN_PROGRAM_ID.toBase58() &&
          Buffer.from(raw.data, 'base64').equals(Buffer.from([17])) &&
          raw.accounts?.[0]?.pubkey === wsolAtaStr;
        if (!isWrapTransfer && !isSyncNative) {
          throw new Error(`Unexpected setup instruction ${raw.programId} during SOL wrap`);
        }
      } else {
        throw new Error(`Unexpected non-ATA setup instruction ${raw.programId} for USDC->SOL vault swap`);
      }
    }
    if (wsolAtaStr && role === 'cleanup') {
      const isCloseWsol =
        raw.programId === TOKEN_PROGRAM_ID.toBase58() &&
        Buffer.from(raw.data, 'base64').equals(Buffer.from([9])) &&
        raw.accounts?.[0]?.pubkey === wsolAtaStr &&
        (!userStr || (raw.accounts?.[1]?.pubkey === userStr && raw.accounts?.[2]?.pubkey === userStr));
      if (!isCloseWsol) {
        throw new Error(`Unexpected cleanup instruction ${raw.programId}`);
      }
    }
  }

  const instructions = keptWithRoles.map((e) => toTransactionInstruction(e.raw));
  const keptSummary = keptWithRoles.map(({ role, raw }) => ({
    role,
    programId: raw.programId,
    accountCount: raw.accounts.length,
    dataBytes: Buffer.from(raw.data, 'base64').length,
  }));

  return {
    instructions,
    stripped: {
      computeBudgetCount,
      tipCount,
      strippedProgramIds: [...new Set(strippedProgramIds)],
      strippedAccounts: [...new Set(strippedAccounts)],
    },
    keptSummary,
  };
}

export function wireSize(message) {
  const short = (n) => (n < 128 ? 1 : n < 16384 ? 2 : 3);
  return (
    short(message.header.numRequiredSignatures) +
    64 * message.header.numRequiredSignatures +
    1 +
    3 +
    short(message.staticAccountKeys.length) +
    32 * message.staticAccountKeys.length +
    32 +
    short(message.compiledInstructions.length) +
    message.compiledInstructions.reduce(
      (sum, ix) =>
        sum +
        1 +
        short(ix.accountKeyIndexes.length) +
        ix.accountKeyIndexes.length +
        short(ix.data.length) +
        ix.data.length,
      0,
    ) +
    short(message.addressTableLookups.length) +
    message.addressTableLookups.reduce(
      (sum, t) =>
        sum +
        32 +
        short(t.writableIndexes.length) +
        t.writableIndexes.length +
        short(t.readonlyIndexes.length) +
        t.readonlyIndexes.length,
      0,
    )
  );
}

export function totalMessageAccounts(message) {
  return (
    message.staticAccountKeys.length +
    message.addressTableLookups.reduce(
      (sum, l) => sum + l.writableIndexes.length + l.readonlyIndexes.length,
      0,
    )
  );
}

export function bufferPda(multisigPda, creator, bufferIndex) {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from('multisig'),
      multisigPda.toBuffer(),
      Buffer.from('transaction_buffer'),
      creator.toBuffer(),
      Buffer.from([bufferIndex]),
    ],
    squads.PROGRAM_ID,
  )[0];
}

export function buildBufferSteps({
  multisigPda,
  transactionPda,
  creator,
  bufferIndex,
  messageBytes,
  blockhash,
  computeUnits = 300_000,
  microLamports = 10_000,
}) {
  if (messageBytes.length > MAX_BUFFER_BYTES) {
    throw new Error(`Inner message ${messageBytes.length} exceeds ${MAX_BUFFER_BYTES}-byte Squads buffer limit`);
  }
  const buffer = bufferPda(multisigPda, creator, bufferIndex);
  const digest = createHash('sha256').update(messageBytes).digest();
  const cb = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  ];
  const chunks = [];
  for (let offset = 0; offset < messageBytes.length; ) {
    const first = offset === 0;
    const makeIx = (len) =>
      first
        ? squads.generated.createTransactionBufferCreateInstruction(
            {
              multisig: multisigPda,
              creator,
              rentPayer: creator,
              transactionBuffer: buffer,
            },
            {
              args: {
                bufferIndex,
                vaultIndex: 0,
                finalBufferHash: [...digest],
                finalBufferSize: messageBytes.length,
                buffer: messageBytes.subarray(offset, offset + len),
              },
            },
          )
        : squads.generated.createTransactionBufferExtendInstruction(
            {
              multisig: multisigPda,
              creator,
              transactionBuffer: buffer,
            },
            {
              args: {
                buffer: messageBytes.subarray(offset, offset + len),
              },
            },
          );
    let len = Math.min(900, messageBytes.length - offset);
    while (
      len > 0 &&
      wireSize(
        new TransactionMessage({
          payerKey: creator,
          recentBlockhash: blockhash,
          instructions: [...cb, makeIx(len)],
        }).compileToV0Message([]),
      ) > PACKET_BYTES
    ) {
      len--;
    }
    if (len === 0) throw new Error('No buffer chunk fits in a Solana transaction');
    chunks.push({
      kind: first ? 'create' : 'extend',
      offset,
      length: len,
      instruction: makeIx(len),
    });
    offset += len;
  }

  const createFromBuffer = squads.generated.createVaultTransactionCreateFromBufferInstruction(
    {
      vaultTransactionCreateItemMultisig: multisigPda,
      vaultTransactionCreateItemTransaction: transactionPda,
      vaultTransactionCreateItemCreator: creator,
      vaultTransactionCreateItemRentPayer: creator,
      vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
      transactionBuffer: buffer,
      creator,
    },
    {
      args: {
        vaultIndex: 0,
        ephemeralSigners: 0,
        transactionMessage: new Uint8Array(6),
        memo: null,
      },
    },
  );

  return { buffer, digestHex: digest.toString('hex'), chunks, createFromBuffer };
}

export async function planSquadsSwap({
  multisigPda,
  vaultPda,
  creator,
  transactionIndex,
  blockhash,
  instructions,
  alts = [],
  prepareComputeUnits = 300_000,
  executeComputeUnits = 1_000_000,
  microLamports = 10_000,
  heapBytes = HEAP_FRAME_BYTES,
}) {
  const innerMessage = new TransactionMessage({
    payerKey: vaultPda,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions,
  });
  const [txPda] = squads.getTransactionPda({ multisigPda, index: transactionIndex });
  const [propPda] = squads.getProposalPda({ multisigPda, transactionIndex });

  const msgBytesNoAlt = Buffer.from(
    squads.utils.transactionMessageToMultisigTransactionMessageBytes({
      message: innerMessage,
      addressLookupTableAccounts: [],
      vaultPda,
    }),
  );
  const msgBytesWithAlt = alts.length
    ? Buffer.from(
        squads.utils.transactionMessageToMultisigTransactionMessageBytes({
          message: innerMessage,
          addressLookupTableAccounts: alts,
          vaultPda,
        }),
      )
    : msgBytesNoAlt;

  const prepCb = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: prepareComputeUnits }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  ];
  const tail = [
    squads.instructions.proposalCreate({ multisigPda, transactionIndex, creator }),
    squads.instructions.proposalApprove({ multisigPda, transactionIndex, member: creator }),
  ];

  const createNoAlt = squads.instructions.vaultTransactionCreate({
    multisigPda,
    transactionIndex,
    creator,
    vaultIndex: 0,
    ephemeralSigners: 0,
    transactionMessage: innerMessage,
    addressLookupTableAccounts: [],
  });
  const createWithAlt = alts.length
    ? squads.instructions.vaultTransactionCreate({
        multisigPda,
        transactionIndex,
        creator,
        vaultIndex: 0,
        ephemeralSigners: 0,
        transactionMessage: innerMessage,
        addressLookupTableAccounts: alts,
      })
    : createNoAlt;

  const measurePrep = (ixs) =>
    wireSize(
      new TransactionMessage({ payerKey: creator, recentBlockhash: blockhash, instructions: [...prepCb, ...ixs] }).compileToV0Message(
        [],
      ),
    );

  const createCombinedNoAlt = measurePrep([createNoAlt, ...tail]);
  const createOnlyNoAlt = measurePrep([createNoAlt]);
  const createCombinedWithAlt = measurePrep([createWithAlt, ...tail]);
  const createOnlyWithAlt = measurePrep([createWithAlt]);

  const measureExec = async (msgBytes, execAlts) => {
    const [msMsg] = squads.types.transactionMessageBeet.deserialize(msgBytes);
    const fakeConn = {
      getAddressLookupTable: async (key) => ({ value: execAlts.find((a) => a.key.equals(key)) ?? null }),
    };
    const resolved = await squads.utils.accountsForTransactionExecute({
      connection: fakeConn,
      message: msMsg,
      ephemeralSignerBumps: [],
      vaultPda,
      transactionPda: txPda,
    });
    const execIx = squads.generated.createVaultTransactionExecuteInstruction({
      multisig: multisigPda,
      proposal: propPda,
      transaction: txPda,
      member: creator,
      anchorRemainingAccounts: resolved.accountMetas,
    });
    const execCb = [
      ComputeBudgetProgram.requestHeapFrame({ bytes: heapBytes }),
      ComputeBudgetProgram.setComputeUnitLimit({ units: executeComputeUnits }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    ];
    const v0 = new TransactionMessage({
      payerKey: creator,
      recentBlockhash: blockhash,
      instructions: [...execCb, execIx],
    }).compileToV0Message(execAlts);
    return {
      wireBytes: wireSize(v0),
      totalAccounts: totalMessageAccounts(v0),
      staticAccounts: v0.staticAccountKeys.length,
      remainingAccounts: resolved.accountMetas.length,
    };
  };

  const execNoAlt = await measureExec(msgBytesNoAlt, []);
  const execWithAlt = alts.length ? await measureExec(msgBytesWithAlt, alts) : execNoAlt;

  const useAlts = alts.length > 0;
  const chosenExec = useAlts ? execWithAlt : execNoAlt;
  const chosenMsgBytes = useAlts ? msgBytesWithAlt : msgBytesNoAlt;
  const chosenCombined = useAlts ? createCombinedWithAlt : createCombinedNoAlt;
  const chosenOnly = useAlts ? createOnlyWithAlt : createOnlyNoAlt;

  const fitsExecute =
    chosenExec.wireBytes <= PACKET_BYTES && chosenExec.totalAccounts <= MAX_TX_ACCOUNTS;

  let path;
  let prepareMode;
  if (!fitsExecute) {
    path = 'oversize_execute';
    prepareMode = 'unexecutable';
  } else if (chosenCombined <= PACKET_BYTES) {
    path = useAlts ? 'lookup_table' : 'inline';
    prepareMode = 'combined';
  } else if (chosenOnly <= PACKET_BYTES) {
    path = useAlts ? 'lookup_table' : 'inline';
    prepareMode = 'split';
  } else if (chosenMsgBytes.length <= MAX_BUFFER_BYTES) {
    path = 'buffer';
    prepareMode = 'buffer';
  } else {
    path = 'oversize_message';
    prepareMode = 'unexecutable';
  }

  return {
    path,
    prepareMode,
    useAlts,
    fitsExecute,
    messageBytes: chosenMsgBytes,
    sizes: {
      innerMessageBytes: chosenMsgBytes.length,
      innerMessageBytesNoAlt: msgBytesNoAlt.length,
      innerMessageBytesWithAlt: msgBytesWithAlt.length,
      prepareTransactionBytes: prepareMode === 'combined' ? chosenCombined : chosenOnly,
      prepareTransactionBytesNoAlt: createCombinedNoAlt,
      prepareTransactionBytesWithAlt: createCombinedWithAlt,
      prepareCreateOnlyBytesWithAlt: createOnlyWithAlt,
      inlineFitsWithoutLookupTable:
        createCombinedNoAlt <= PACKET_BYTES &&
        execNoAlt.wireBytes <= PACKET_BYTES &&
        execNoAlt.totalAccounts <= MAX_TX_ACCOUNTS,
      executeTransactionBytes: chosenExec.wireBytes,
      executeTransactionBytesNoAlt: execNoAlt.wireBytes,
      executeAccountCount: chosenExec.totalAccounts,
      executeStaticAccountCount: chosenExec.staticAccounts,
      executeRemainingAccountCount: chosenExec.remainingAccounts,
    },
  };
}

export function decodeStoredVaultMessage(message, alts = []) {
  const loadedWritable = [];
  const loadedReadonly = [];
  for (const lookup of message.addressTableLookups ?? []) {
    const table = alts.find((t) => t.key.equals(lookup.accountKey));
    if (!table) {
      throw new Error(`Missing verified lookup table ${lookup.accountKey.toBase58()}`);
    }
    for (const idx of lookup.writableIndexes) {
      const key = table.state.addresses[idx];
      if (!key) throw new Error(`Out-of-bounds ALT writable index ${idx}`);
      loadedWritable.push(key);
    }
    for (const idx of lookup.readonlyIndexes) {
      const key = table.state.addresses[idx];
      if (!key) throw new Error(`Out-of-bounds ALT readonly index ${idx}`);
      loadedReadonly.push(key);
    }
  }
  const fullKeys = [...message.accountKeys, ...loadedWritable, ...loadedReadonly];
  return message.instructions.map((ix) => ({
    programId: fullKeys[ix.programIdIndex].toBase58(),
    accounts: [...ix.accountIndexes].map((i) => fullKeys[i].toBase58()),
    data: Buffer.from(ix.data).toString('base64'),
  }));
}

export function transactionKeys(tx) {
  return [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
}

export function parseExecutionLogs(
  logs = [],
  innerInstructions = [],
  accountKeys = [],
  programLabels = {},
  routePlan = [],
) {
  const stack = [];
  const calls = [];
  let deepestInvokeLevel = 0;
  let jupiterInvokeLevel = null;
  let jupiterUnitsConsumed = null;
  let squadsUnitsConsumed = null;
  const dexCalls = [];

  for (const line of logs ?? []) {
    const inv = /^Program (\S+) invoke \[(\d+)\]$/.exec(line);
    if (inv) {
      const programId = inv[1];
      const level = Number(inv[2]);
      const parent = stack.at(-1) ?? null;
      const node = {
        programId,
        level,
        deepestLevel: level,
        parentProgramId: parent?.programId ?? null,
        parentLevel: parent?.level ?? null,
        unitsConsumed: null,
        status: null,
      };
      for (const ancestor of stack) {
        if (level > ancestor.deepestLevel) ancestor.deepestLevel = level;
      }
      if (level > deepestInvokeLevel) deepestInvokeLevel = level;
      if (programId === JUPITER_AGG_PROGRAM.toBase58() && jupiterInvokeLevel === null) {
        jupiterInvokeLevel = level;
      }
      calls.push(node);
      stack.push(node);
      continue;
    }

    const cu = /^Program (\S+) consumed (\d+) of \d+ compute units$/.exec(line);
    if (cu) {
      const top = stack.at(-1);
      if (top && top.programId === cu[1]) {
        top.unitsConsumed = Number(cu[2]);
      }
      continue;
    }

    const end = /^Program (\S+) (success|failed: .*)$/.exec(line);
    if (end) {
      const node = stack.pop();
      if (!node) continue;
      node.status = end[2] === 'success' ? 'success' : end[2];
      if (node.programId === squads.PROGRAM_ID.toBase58() && node.level === 1) {
        squadsUnitsConsumed = node.unitsConsumed;
      }
      if (node.programId === JUPITER_AGG_PROGRAM.toBase58() && node.level === jupiterInvokeLevel) {
        jupiterUnitsConsumed = node.unitsConsumed;
      }
      if (
        node.parentProgramId === JUPITER_AGG_PROGRAM.toBase58() &&
        !NON_DEX_PROGRAMS.has(node.programId)
      ) {
        dexCalls.push(node);
      }
    }
  }

  let innerInstructionsMaxStackHeight = 0;
  for (const group of innerInstructions ?? []) {
    for (const ix of group.instructions ?? []) {
      const sh = ix.stackHeight ?? 0;
      if (sh > innerInstructionsMaxStackHeight) innerInstructionsMaxStackHeight = sh;
    }
  }

  const dexPrograms = dexCalls.map((node, i) => {
    const labelFromMap = programLabels[node.programId] ?? null;
    const planLabel = (p) => p?.swapInfo?.label ?? p?.label ?? null;
    const planAmm = (p) => p?.swapInfo?.ammKey ?? p?.ammKey ?? null;
    const matchedPlan =
      routePlan.find((p) => labelFromMap && planLabel(p) === labelFromMap) ??
      routePlan[i] ??
      null;
    return {
      programId: node.programId,
      label: labelFromMap ?? planLabel(matchedPlan) ?? 'Unknown',
      ammKey: planAmm(matchedPlan),
      invokeLevel: node.level,
      deepestInvokeLevel: node.deepestLevel,
      unitsConsumed: node.unitsConsumed,
      status: node.status,
    };
  });

  return {
    deepestInvokeLevel,
    innerInstructionsMaxStackHeight,
    jupiterInvokeLevel,
    jupiterUnitsConsumed,
    squadsUnitsConsumed,
    dexPrograms,
    calls,
  };
}

export function tokenBalanceDelta(tx, ownerAddress, mintAddress) {
  const sum = (rows) =>
    (rows ?? [])
      .filter((r) => r.owner === ownerAddress && r.mint === mintAddress)
      .reduce((acc, r) => acc + BigInt(r.uiTokenAmount.amount), 0n);
  const before = sum(tx.meta?.preTokenBalances);
  const after = sum(tx.meta?.postTokenBalances);
  return { before, after, delta: after - before };
}

export function solBalanceDelta(tx, address) {
  const keys = transactionKeys(tx);
  const idx = keys.indexOf(address);
  if (idx < 0) return { present: false, before: 0n, after: 0n, delta: 0n };
  const before = nativeInteger(tx.meta.preBalances[idx]);
  const after = nativeInteger(tx.meta.postBalances[idx]);
  return { present: true, before, after, delta: after - before };
}
