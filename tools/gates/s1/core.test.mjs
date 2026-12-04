import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
} from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import {
  advance,
  makeSvm,
  requireSuccess,
  sendV0,
  setupMultisig,
} from '@opensquadron/testkit';
import {
  HEAP_FRAME_BYTES,
  JITO_TIP_ACCOUNTS,
  JUPITER_AGG_PROGRAM,
  R1_MULTISIG,
  R1_VAULT,
  R1_WSOL_ATA,
  RIG,
  WSOL_MINT,
  assertSame,
  buildBufferSteps,
  checkCap,
  decodeStoredVaultMessage,
  loadRigR1Config,
  loadS0Config,
  nativeInteger,
  parseExecutionLogs,
  planSquadsSwap,
  priorityFeeLamports,
  serializeInstruction,
  stripSwapInstructions,
} from './core.mjs';

test('s0 and rig proof files load and match pinned R1 and Jupiter endpoints', () => {
  const s0 = loadS0Config();
  assert.equal(s0.host, 'lite-api.jup.ag');
  assert.equal(s0.quotePath, '/swap/v1/quote');
  assert.equal(s0.swapInstructionsPath, '/swap/v1/swap-instructions');
  assert.equal(s0.keyNeeded, false);

  const r1 = loadRigR1Config();
  assert.equal(r1.multisig, R1_MULTISIG.toBase58());
  assert.equal(r1.vault, R1_VAULT.toBase58());
});

test('spending caps, priority fee caps, endpoint mismatch, and integer checks fail closed', () => {
  checkCap({ sol: '19999999', usdc: '2499999' }, { sol: 1n, usdc: 1n });
  assert.throws(() => checkCap({ sol: '19999999', usdc: '0' }, { sol: 2n, usdc: 0n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '2000000' }, { sol: 0n, usdc: 500_001n }), /SPENDING_CAP/);
  assert.throws(() => checkCap({ sol: '0', usdc: '0' }, { sol: -1n, usdc: 0n }), /Negative/);

  assert.equal(priorityFeeLamports(1_400_000, 10_000), 14_000n);
  assert.equal(priorityFeeLamports(1_000_000, 20_000), 20_000n);
  assert.throws(() => priorityFeeLamports(1_400_000, 20_000), /PRIORITY_FEE_CAP/);

  assertSame({ a: '1', b: [null] }, { a: '1', b: [null] });
  assert.throws(() => assertSame([null], [{ lamports: '1' }]), /ENDPOINT_MISMATCH/);
  assert.throws(() => nativeInteger(Number.MAX_SAFE_INTEGER + 1), /Unsafe/);
});

test('stripSwapInstructions strips compute-budget and Jito tip instructions and rejects unexpected ones', () => {
  const jitoTip = [...JITO_TIP_ACCOUNTS][0];
  const createWsolIx = createAssociatedTokenAccountIdempotentInstruction(
    R1_VAULT,
    R1_WSOL_ATA,
    R1_VAULT,
    WSOL_MINT,
  );
  const closeWsolIx = createCloseAccountInstruction(R1_WSOL_ATA, R1_VAULT, R1_VAULT);
  const swapIx = new TransactionInstruction({
    programId: JUPITER_AGG_PROGRAM,
    keys: [{ pubkey: R1_VAULT, isSigner: true, isWritable: true }],
    data: Buffer.from([1, 2, 3, 4]),
  });
  const tipIx = SystemProgram.transfer({
    fromPubkey: R1_VAULT,
    toPubkey: new PublicKey(jitoTip),
    lamports: 100_000,
  });
  const cbLimit = ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 });
  const cbPrice = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 });

  const toRaw = (ix) => ({
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    data: Buffer.from(ix.data).toString('base64'),
  });

  const result = stripSwapInstructions(
    {
      computeBudgetInstructions: [toRaw(cbLimit), toRaw(cbPrice)],
      setupInstructions: [toRaw(createWsolIx)],
      swapInstruction: toRaw(swapIx),
      cleanupInstruction: toRaw(closeWsolIx),
      otherInstructions: [toRaw(tipIx)],
    },
    { expectedUser: R1_VAULT.toBase58(), expectedWsolAta: R1_WSOL_ATA.toBase58() },
  );

  assert.equal(result.stripped.computeBudgetCount, 2);
  assert.equal(result.stripped.tipCount, 1);
  assert.deepEqual(result.stripped.strippedAccounts, [jitoTip]);
  assert.equal(result.instructions.length, 3);
  assert.ok(
    !result.instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId)),
  );
  assert.equal(result.instructions[0].programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58());
  assert.equal(result.instructions[1].programId.toBase58(), JUPITER_AGG_PROGRAM.toBase58());
  assert.equal(result.instructions[2].programId.toBase58(), TOKEN_PROGRAM_ID.toBase58());

  // Unknown non-tip instruction in otherInstructions fails closed
  const bogusOther = toRaw(
    new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: [],
      data: Buffer.from([0xde, 0xad]),
    }),
  );
  assert.throws(
    () =>
      stripSwapInstructions(
        {
          computeBudgetInstructions: [],
          setupInstructions: [toRaw(createWsolIx)],
          swapInstruction: toRaw(swapIx),
          cleanupInstruction: toRaw(closeWsolIx),
          otherInstructions: [bogusOther],
        },
        { expectedUser: R1_VAULT.toBase58(), expectedWsolAta: R1_WSOL_ATA.toBase58() },
      ),
    /Refusing unexpected instruction/,
  );

  // Unexpected foreign signer fails closed
  const foreignSignerSwap = toRaw(
    new TransactionInstruction({
      programId: JUPITER_AGG_PROGRAM,
      keys: [
        { pubkey: R1_VAULT, isSigner: true, isWritable: true },
        { pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([1, 2, 3, 4]),
    }),
  );
  assert.throws(
    () =>
      stripSwapInstructions(
        {
          computeBudgetInstructions: [],
          setupInstructions: [],
          swapInstruction: foreignSignerSwap,
          cleanupInstruction: null,
          otherInstructions: [],
        },
        { expectedUser: R1_VAULT.toBase58(), expectedWsolAta: R1_WSOL_ATA.toBase58() },
      ),
    /Unexpected signer/,
  );
});

test('parseExecutionLogs extracts deepest invoke level and DEX programs for multi-hop Squads swap', () => {
  const byreal = 'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2';
  const raydiumClmm = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK';
  const logs = [
    `Program ${squads.PROGRAM_ID.toBase58()} invoke [1]`,
    'Program log: Instruction: VaultTransactionExecute',
    `Program ${ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()} invoke [2]`,
    `Program ${SystemProgram.programId.toBase58()} invoke [3]`,
    `Program ${SystemProgram.programId.toBase58()} success`,
    `Program ${ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()} success`,
    `Program ${JUPITER_AGG_PROGRAM.toBase58()} invoke [2]`,
    'Program log: Instruction: SharedAccountsRoute',
    `Program ${byreal} invoke [3]`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} invoke [4]`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} success`,
    `Program ${byreal} invoke [4]`,
    `Program ${byreal} success`,
    `Program ${byreal} consumed 41200 of 1150000 compute units`,
    `Program ${byreal} success`,
    `Program ${JUPITER_AGG_PROGRAM.toBase58()} invoke [3]`,
    `Program ${JUPITER_AGG_PROGRAM.toBase58()} success`,
    `Program ${raydiumClmm} invoke [3]`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} invoke [4]`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} success`,
    `Program ${raydiumClmm} consumed 58300 of 1100000 compute units`,
    `Program ${raydiumClmm} success`,
    `Program ${JUPITER_AGG_PROGRAM.toBase58()} consumed 145000 of 1180000 compute units`,
    `Program ${JUPITER_AGG_PROGRAM.toBase58()} success`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} invoke [2]`,
    `Program ${TOKEN_PROGRAM_ID.toBase58()} success`,
    `Program ${squads.PROGRAM_ID.toBase58()} consumed 195000 of 1200000 compute units`,
    `Program ${squads.PROGRAM_ID.toBase58()} success`,
  ];

  const parsed = parseExecutionLogs(
    logs,
    [{ index: 3, instructions: [{ stackHeight: 4 }] }],
    [],
    { [byreal]: 'Byreal', [raydiumClmm]: 'Raydium CLMM' },
    [
      { swapInfo: { label: 'Byreal', ammKey: 'Amm111' } },
      { swapInfo: { label: 'Raydium CLMM', ammKey: 'Amm222' } },
    ],
  );

  assert.equal(parsed.deepestInvokeLevel, 4);
  assert.equal(parsed.innerInstructionsMaxStackHeight, 4);
  assert.equal(parsed.jupiterInvokeLevel, 2);
  assert.equal(parsed.jupiterUnitsConsumed, 145_000);
  assert.equal(parsed.squadsUnitsConsumed, 195_000);
  assert.equal(parsed.dexPrograms.length, 2);
  assert.deepEqual(
    parsed.dexPrograms.map((d) => ({
      programId: d.programId,
      label: d.label,
      ammKey: d.ammKey,
      invokeLevel: d.invokeLevel,
      deepestInvokeLevel: d.deepestInvokeLevel,
      unitsConsumed: d.unitsConsumed,
    })),
    [
      {
        programId: byreal,
        label: 'Byreal',
        ammKey: 'Amm111',
        invokeLevel: 3,
        deepestInvokeLevel: 4,
        unitsConsumed: 41_200,
      },
      {
        programId: raydiumClmm,
        label: 'Raydium CLMM',
        ammKey: 'Amm222',
        invokeLevel: 3,
        deepestInvokeLevel: 4,
        unitsConsumed: 58_300,
      },
    ],
  );
});

test('planSquadsSwap selects inline, lookup_table, and buffer paths accurately', async () => {
  const bh = PublicKey.default.toBase58();
  const smallIx = SystemProgram.transfer({
    fromPubkey: R1_VAULT,
    toPubkey: RIG,
    lamports: 1000,
  });

  // 1. Inline path (no ALTs)
  const inlinePlan = await planSquadsSwap({
    multisigPda: R1_MULTISIG,
    vaultPda: R1_VAULT,
    creator: RIG,
    transactionIndex: 1n,
    blockhash: bh,
    instructions: [smallIx],
    alts: [],
  });
  assert.equal(inlinePlan.path, 'inline');
  assert.equal(inlinePlan.prepareMode, 'combined');
  assert.equal(inlinePlan.fitsExecute, true);

  // 2. Lookup table path (36 accounts compressed via 1 ALT)
  const extraKeys = Array.from({ length: 36 }, () => Keypair.generate().publicKey);
  const alt = new AddressLookupTableAccount({
    key: Keypair.generate().publicKey,
    state: {
      deactivationSlot: BigInt('18446744073709551615'),
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses: extraKeys,
    },
  });
  const bigIx = new TransactionInstruction({
    programId: JUPITER_AGG_PROGRAM,
    keys: [
      { pubkey: R1_VAULT, isSigner: true, isWritable: true },
      ...extraKeys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
    ],
    data: Buffer.alloc(48, 7),
  });
  const altPlan = await planSquadsSwap({
    multisigPda: R1_MULTISIG,
    vaultPda: R1_VAULT,
    creator: RIG,
    transactionIndex: 2n,
    blockhash: bh,
    instructions: [bigIx],
    alts: [alt],
  });
  assert.equal(altPlan.path, 'lookup_table');
  assert.equal(altPlan.prepareMode, 'combined');
  assert.equal(altPlan.fitsExecute, true);
  assert.equal(altPlan.sizes.inlineFitsWithoutLookupTable, false);
  assert.ok(altPlan.sizes.prepareTransactionBytes <= 1232);
  assert.ok(altPlan.sizes.executeTransactionBytes <= 1232);

  // 3. Buffer path (inner instruction with 1100-byte payload overflows single create tx, fits buffer)
  const hugeDataIx = new TransactionInstruction({
    programId: JUPITER_AGG_PROGRAM,
    keys: [{ pubkey: R1_VAULT, isSigner: true, isWritable: true }],
    data: Buffer.alloc(1100, 3),
  });
  const bufferPlan = await planSquadsSwap({
    multisigPda: R1_MULTISIG,
    vaultPda: R1_VAULT,
    creator: RIG,
    transactionIndex: 3n,
    blockhash: bh,
    instructions: [hugeDataIx],
    alts: [],
  });
  assert.equal(bufferPlan.path, 'buffer');
  assert.equal(bufferPlan.prepareMode, 'buffer');
  assert.equal(bufferPlan.fitsExecute, true);
});

test('LiteSVM verifies buffer path, heap-frame v0 execute, decodeStoredVaultMessage, cancel and reclaim', async () => {
  const svm = makeSvm({ snapshot: 'jupiter' });
  const squad = setupMultisig(svm);
  requireSuccess(squad.create);
  svm.airdrop(squad.vaultPda, 10_000_000n);

  // Test 1: Buffer create -> propose -> approve -> execute with 256 KiB heap frame -> reclaim
  const dest = Keypair.generate().publicKey;
  const innerIxs = Array.from({ length: 4 }, (_, i) =>
    SystemProgram.transfer({
      fromPubkey: squad.vaultPda,
      toPubkey: dest,
      lamports: 300_000 + i,
    }),
  );
  const txIndex1 = 1n;
  const [txPda1] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: txIndex1 });
  const [propPda1] = squads.getProposalPda({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex1,
  });

  const plan = await planSquadsSwap({
    multisigPda: squad.multisigPda,
    vaultPda: squad.vaultPda,
    creator: squad.member.publicKey,
    transactionIndex: txIndex1,
    blockhash: svm.latestBlockhash(),
    instructions: innerIxs,
    alts: [],
  });

  const buf = buildBufferSteps({
    multisigPda: squad.multisigPda,
    transactionPda: txPda1,
    creator: squad.member.publicKey,
    bufferIndex: 0,
    messageBytes: plan.messageBytes,
    blockhash: svm.latestBlockhash(),
  });
  for (const ch of buf.chunks) {
    requireSuccess(sendV0(svm, squad.member, [squad.member], [ch.instruction], `buffer-${ch.kind}`));
    advance(svm);
  }
  requireSuccess(
    sendV0(
      svm,
      squad.member,
      [squad.member],
      [
        buf.createFromBuffer,
        squads.instructions.proposalCreate({
          multisigPda: squad.multisigPda,
          transactionIndex: txIndex1,
          creator: squad.member.publicKey,
        }),
        squads.instructions.proposalApprove({
          multisigPda: squad.multisigPda,
          transactionIndex: txIndex1,
          member: squad.member.publicKey,
        }),
      ],
      'create-from-buffer',
    ),
  );
  advance(svm);

  // Verify stored VaultTransaction decodes identically to persisted intent
  const storedRaw = svm.getAccount(txPda1);
  assert.ok(storedRaw);
  const [stored] = squads.accounts.VaultTransaction.deserialize(Buffer.from(storedRaw.data));
  const decoded = decodeStoredVaultMessage(stored.message, []);
  const expectedIntent = innerIxs.map(serializeInstruction).map((ix) => ({
    programId: ix.programId,
    accounts: ix.keys.map((k) => k.pubkey),
    data: ix.data,
  }));
  assertSame(decoded, expectedIntent);

  // Execute with requestHeapFrame(262144)
  const resolved = await squads.utils.accountsForTransactionExecute({
    connection: { getAddressLookupTable: async () => ({ value: null }) },
    message: stored.message,
    ephemeralSignerBumps: [...stored.ephemeralSignerBumps],
    vaultPda: squad.vaultPda,
    transactionPda: txPda1,
  });
  const execIx = squads.generated.createVaultTransactionExecuteInstruction({
    multisig: squad.multisigPda,
    proposal: propPda1,
    transaction: txPda1,
    member: squad.member.publicKey,
    anchorRemainingAccounts: resolved.accountMetas,
  });
  requireSuccess(
    sendV0(
      svm,
      squad.member,
      [squad.member],
      [
        ComputeBudgetProgram.requestHeapFrame({ bytes: HEAP_FRAME_BYTES }),
        ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
        execIx,
      ],
      'execute-with-heap',
    ),
  );
  advance(svm);
  assert.equal(svm.getAccount(dest)?.lamports, 1_200_006n);

  // Reclaim closed VaultTransaction + Proposal
  requireSuccess(
    sendV0(
      svm,
      squad.member,
      [squad.member],
      [
        squads.instructions.vaultTransactionAccountsClose({
          multisigPda: squad.multisigPda,
          rentCollector: squad.member.publicKey,
          transactionIndex: txIndex1,
        }),
      ],
      'reclaim',
    ),
  );
  advance(svm);
  assert.equal(svm.getAccount(txPda1), null);
  assert.equal(svm.getAccount(propPda1), null);

  // Test 2: Cancel an Approved proposal (failure-recovery path) and reclaim
  const txIndex2 = 2n;
  const [txPda2] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: txIndex2 });
  const [propPda2] = squads.getProposalPda({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex2,
  });
  const plan2 = await planSquadsSwap({
    multisigPda: squad.multisigPda,
    vaultPda: squad.vaultPda,
    creator: squad.member.publicKey,
    transactionIndex: txIndex2,
    blockhash: svm.latestBlockhash(),
    instructions: [innerIxs[0]],
    alts: [],
  });
  const buf2 = buildBufferSteps({
    multisigPda: squad.multisigPda,
    transactionPda: txPda2,
    creator: squad.member.publicKey,
    bufferIndex: 1,
    messageBytes: plan2.messageBytes,
    blockhash: svm.latestBlockhash(),
  });
  requireSuccess(sendV0(svm, squad.member, [squad.member], [buf2.chunks[0].instruction], 'buf2'));
  advance(svm);
  requireSuccess(
    sendV0(
      svm,
      squad.member,
      [squad.member],
      [
        buf2.createFromBuffer,
        squads.instructions.proposalCreate({
          multisigPda: squad.multisigPda,
          transactionIndex: txIndex2,
          creator: squad.member.publicKey,
        }),
        squads.instructions.proposalApprove({
          multisigPda: squad.multisigPda,
          transactionIndex: txIndex2,
          member: squad.member.publicKey,
        }),
      ],
      'prep2',
    ),
  );
  advance(svm);
  requireSuccess(
    sendV0(
      svm,
      squad.member,
      [squad.member],
      [
        squads.instructions.proposalCancelV2({
          multisigPda: squad.multisigPda,
          transactionIndex: txIndex2,
          member: squad.member.publicKey,
        }),
        squads.instructions.vaultTransactionAccountsClose({
          multisigPda: squad.multisigPda,
          rentCollector: squad.member.publicKey,
          transactionIndex: txIndex2,
        }),
      ],
      'cancel-and-reclaim',
    ),
  );
  advance(svm);
  assert.equal(svm.getAccount(txPda2), null);
  assert.equal(svm.getAccount(propPda2), null);
});
