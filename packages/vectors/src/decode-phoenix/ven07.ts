import { PublicKey, TransactionInstruction, TransactionMessage } from '@solana/web3.js';
import type { Address, DecodedAction, Ix, RiskFlag } from '@opensquadron/contracts';
import { DecodedActionSchema, IxSchema, RiskFlagSchema, TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import {
  CANONICAL_MINT,
  EMBER_PROGRAM,
  EMBER_STATE,
  ETERNAL_PROGRAM,
  USDC_ASSET,
  USDC_MINT,
  encode,
  sha256,
} from './oracle.ts';

const SYSTEM_PROGRAM: Address = '11111111111111111111111111111111';
const ATA_PROGRAM: Address = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const R1_MULTISIG: Address = '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi';
const R1_VAULT: Address = '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J';
const R1_RIG: Address = 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY';
const R1_TRADER_PDA: Address = 'BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts';
const R1_VAULT_USDC_ATA: Address = 'FPy8V16BuTt1AQBny54aFg1JTDZbeBs7BEnkZhxWTKwS';
const R1_VAULT_PHX_ATA: Address = 'A8sZej1jzvdp8DVHjGcLRVmCWDKsDQkvQRVfWWnExiXM';
const OTHER_DELEGATE: Address = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

const LOG_AUTHORITY: Address = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
const GLOBAL_CONFIG: Address = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
const GLOBAL_VAULT: Address = 'csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu';
const EMBER_VAULT: Address = 'FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq';
const PERP_ASSET_MAP: Address = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC';
const GTI_HEADER: Address = 'HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK';
const ATB_HEADER: Address = '2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok';
const WITHDRAW_QUEUE: Address = '3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K';
const SOL_MARKET: Address = '71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2';
const SOL_SPLINE: Address = 'EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM';

export interface Ven07StoredMessageCase {
  readonly name: string;
  readonly step: string;
  readonly source: 'proof/ven07.json' | 'compiledVaultMessageVariant';
  readonly transactionIndex: string;
  readonly createSignature?: string;
  readonly executeSignature?: string;
  readonly payloadSha256: string;
  readonly encoding: 'compact';
  readonly compactHex: string;
  readonly inputs: Ix[];
  readonly expectedActions: DecodedAction[];
  readonly expectedFlags: RiskFlag[];
}

export interface Ven07Case {
  readonly name: string;
  readonly step: string;
  readonly source: 'proof/ven07.json' | 'compiledVaultMessageVariant';
  readonly storedMessage: string;
  readonly instructionIndex: number;
  readonly input: Ix;
  readonly expected: DecodedAction;
  readonly expectedFlags: RiskFlag[];
}

export interface Ven07DecodeFile {
  readonly format: 'vectors-decode-v1';
  readonly generatedBy: string;
  readonly source: 'proof/ven07.json';
  readonly programId: Address;
  readonly emberProgramId: Address;
  readonly emberState: Address;
  readonly context: {
    readonly asset: typeof USDC_ASSET;
    readonly canonicalMint: Address;
    readonly multisig: Address;
    readonly r1Vault: Address;
    readonly rig: Address;
    readonly traderPda: Address;
    readonly vaultUsdcAta: Address;
    readonly vaultPhoenixAta: Address;
    readonly solMarket: Address;
  };
  readonly storedMessages: Ven07StoredMessageCase[];
  readonly cases: Ven07Case[];
}

const k = (pubkey: Address, isSigner: boolean, isWritable: boolean): Ix['keys'][number] => ({
  pubkey,
  isSigner,
  isWritable,
});

function delegateFlag(account: Address, delegate: Address, amount: string): RiskFlag {
  return {
    code: 'TOKEN_DELEGATE_OR_CLOSE',
    severity: 'danger',
    enforcement: 'advisory',
    evidence: { account, delegate, amount },
  };
}

/** Compiles instructions with Squads vault as payerKey into Squads compact vault message bytes. */
export function compileCompactVaultMessage(instructions: readonly Ix[], vault: Address): Uint8Array {
  const web3Ixs = instructions.map(
    (ix) =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((meta) => ({
          pubkey: new PublicKey(meta.pubkey),
          isSigner: meta.isSigner,
          isWritable: meta.isWritable,
        })),
        data: Buffer.from(ix.dataB64, 'base64'),
      }),
  );
  const message = new TransactionMessage({
    payerKey: new PublicKey(vault),
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: web3Ixs,
  }).compileToV0Message();

  const numSigners = message.header.numRequiredSignatures;
  const numWritableSigners = numSigners - message.header.numReadonlySignedAccounts;
  const numWritableNonSigners =
    message.staticAccountKeys.length - numSigners - message.header.numReadonlyUnsignedAccounts;

  const chunks: Uint8Array[] = [
    Uint8Array.of(numSigners, numWritableSigners, numWritableNonSigners, message.staticAccountKeys.length),
    ...message.staticAccountKeys.map((pk) => pk.toBytes()),
    Uint8Array.of(message.compiledInstructions.length),
  ];

  for (const ix of message.compiledInstructions) {
    const dataLen = Uint8Array.of(ix.data.length & 0xff, (ix.data.length >> 8) & 0xff);
    chunks.push(
      Uint8Array.of(ix.programIdIndex, ix.accountKeyIndexes.length),
      Uint8Array.from(ix.accountKeyIndexes),
      dataLen,
      Uint8Array.from(ix.data),
    );
  }
  chunks.push(Uint8Array.of(0)); // zero address table lookups

  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Decompiles Squads compact vault message bytes (zero ALTs) into contract Ix objects with compiled flags. */
export function decompileCompactVaultMessage(bytes: Uint8Array): Ix[] {
  let offset = 0;
  const readU8 = (): number => {
    if (offset >= bytes.length) throw new Error('Unexpected end of compact vault message');
    return bytes[offset++]!;
  };
  const readU16 = (): number => {
    const lo = readU8();
    const hi = readU8();
    return lo | (hi << 8);
  };

  const numSigners = readU8();
  const numWritableSigners = readU8();
  const numWritableNonSigners = readU8();
  const keyCount = readU8();
  const keys: Address[] = [];
  for (let i = 0; i < keyCount; i++) {
    if (offset + 32 > bytes.length) throw new Error('Truncated static account key');
    keys.push(new PublicKey(bytes.subarray(offset, offset + 32)).toBase58());
    offset += 32;
  }
  const ixCount = readU8();
  const instructions: Ix[] = [];
  for (let i = 0; i < ixCount; i++) {
    const programIdIndex = readU8();
    const acctCount = readU8();
    const acctIndexes: number[] = [];
    for (let j = 0; j < acctCount; j++) acctIndexes.push(readU8());
    const dataLen = readU16();
    if (offset + dataLen > bytes.length) throw new Error('Truncated instruction data');
    const data = bytes.subarray(offset, offset + dataLen);
    offset += dataLen;

    const programId = keys[programIdIndex];
    if (!programId) throw new Error(`Program index ${programIdIndex} out of bounds`);
    instructions.push({
      programId,
      keys: acctIndexes.map((idx) => {
        const pubkey = keys[idx];
        if (!pubkey) throw new Error(`Account index ${idx} out of bounds`);
        const isSigner = idx < numSigners;
        const isWritable = isSigner
          ? idx < numWritableSigners
          : idx < numSigners + numWritableNonSigners;
        return { pubkey, isSigner, isWritable };
      }),
      dataB64: Buffer.from(data).toString('base64'),
    });
  }
  const altCount = readU8();
  if (altCount !== 0 || offset !== bytes.length) {
    throw new Error(`Unexpected trailing bytes or ALTs in compact vault message (alts=${altCount})`);
  }
  return instructions;
}

export function buildVen07Cases(): { storedMessages: Ven07StoredMessageCase[]; cases: Ven07Case[] } {
  // Raw uncompiled instructions exactly as recorded in proof/ven07.json proposals 24..27.
  const rawCreatePhxAta: Ix = {
    programId: ATA_PROGRAM,
    keys: [
      k(R1_VAULT, true, true),
      k(R1_VAULT_PHX_ATA, false, true),
      k(R1_VAULT, false, false),
      k(CANONICAL_MINT, false, false),
      k(SYSTEM_PROGRAM, false, false),
      k(TOKEN_PROGRAM_ID, false, false),
    ],
    dataB64: 'AQ==',
  };
  const rawEmberDeposit: Ix = {
    programId: EMBER_PROGRAM,
    keys: [
      k(R1_VAULT, true, false),
      k(EMBER_STATE, false, false),
      k(USDC_MINT, false, false),
      k(CANONICAL_MINT, false, true),
      k(R1_VAULT_USDC_ATA, false, true),
      k(R1_VAULT_PHX_ATA, false, true),
      k(EMBER_VAULT, false, true),
      k(TOKEN_PROGRAM_ID, false, false),
    ],
    dataB64: '8iPGiVLh8rZAS0wAAAAAAA==',
  };
  const rawDepositFunds: Ix = {
    programId: ETERNAL_PROGRAM,
    keys: [
      k(ETERNAL_PROGRAM, false, false),
      k(LOG_AUTHORITY, false, false),
      k(GLOBAL_CONFIG, false, true),
      k(R1_VAULT, true, false),
      k(R1_VAULT_PHX_ATA, false, true),
      k(R1_TRADER_PDA, false, true),
      k(GLOBAL_VAULT, false, true),
      k(TOKEN_PROGRAM_ID, false, false),
      k(GTI_HEADER, false, true),
      k(ATB_HEADER, false, true),
    ],
    dataB64: 'yic00zUU+lhAS0wAAAAAAA==',
  };
  const rawOpenSolShort: Ix = {
    programId: ETERNAL_PROGRAM,
    keys: [
      k(ETERNAL_PROGRAM, false, false),
      k(LOG_AUTHORITY, false, false),
      k(GLOBAL_CONFIG, false, true),
      k(R1_VAULT, true, false),
      k(R1_TRADER_PDA, false, true),
      k(PERP_ASSET_MAP, false, true),
      k(GTI_HEADER, false, true),
      k(ATB_HEADER, false, true),
      k(SOL_MARKET, false, true),
      k(SOL_SPLINE, false, true),
    ],
    dataB64: 'WnbA/MBjJ5ECAQHqFQAAAAAAAAEAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAAAAABkAAAAAAAAAAAAAAAAAAAAAAAA=',
  };
  const rawCloseSolShort: Ix = {
    programId: ETERNAL_PROGRAM,
    keys: [
      k(ETERNAL_PROGRAM, false, false),
      k(LOG_AUTHORITY, false, false),
      k(GLOBAL_CONFIG, false, true),
      k(R1_VAULT, true, false),
      k(R1_TRADER_PDA, false, true),
      k(PERP_ASSET_MAP, false, true),
      k(GTI_HEADER, false, true),
      k(ATB_HEADER, false, true),
      k(SOL_MARKET, false, true),
      k(SOL_SPLINE, false, true),
    ],
    dataB64: 'WnbA/MBjJ5ECAAE3FwAAAAAAAAEAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAAAAABoAAAAAAAAAAAAAAAAAAAAAgAA=',
  };
  const rawApproveEmber: Ix = {
    programId: TOKEN_PROGRAM_ID,
    keys: [
      k(R1_VAULT_PHX_ATA, false, true),
      k(EMBER_STATE, false, false),
      k(R1_VAULT, true, false),
    ],
    dataB64: 'BF9FTAAAAAAA',
  };
  const rawWithdrawFunds: Ix = {
    programId: ETERNAL_PROGRAM,
    keys: [
      k(ETERNAL_PROGRAM, false, false),
      k(LOG_AUTHORITY, false, false),
      k(GLOBAL_CONFIG, false, true),
      k(R1_VAULT, true, false),
      k(R1_TRADER_PDA, false, true),
      k(PERP_ASSET_MAP, false, true),
      k(GLOBAL_VAULT, false, true),
      k(R1_VAULT_PHX_ATA, false, true),
      k(TOKEN_PROGRAM_ID, false, false),
      k(GTI_HEADER, false, true),
      k(ATB_HEADER, false, true),
      k(WITHDRAW_QUEUE, false, true),
    ],
    dataB64: '8SQdb9AfaNlfRUwAAAAAAA==',
  };
  const rawEmberWithdraw: Ix = {
    programId: EMBER_PROGRAM,
    keys: [
      k(R1_VAULT, true, false),
      k(EMBER_STATE, false, false),
      k(USDC_MINT, false, false),
      k(CANONICAL_MINT, false, true),
      k(R1_VAULT_USDC_ATA, false, true),
      k(R1_VAULT_PHX_ATA, false, true),
      k(EMBER_VAULT, false, true),
      k(TOKEN_PROGRAM_ID, false, false),
    ],
    dataB64: 'txJGnJRtoSIBX0VMAAAAAAA=',
  };

  // Compiled variants derived from the real withdrawal parameters (4,998,495 micro-USDC = 4.998495 USDC).
  const approveCheckedData = Buffer.alloc(10);
  approveCheckedData[0] = 13;
  approveCheckedData.writeBigUInt64LE(4_998_495n, 1);
  approveCheckedData[9] = 6;
  const rawApproveCheckedEmber: Ix = {
    programId: TOKEN_PROGRAM_ID,
    keys: [
      k(R1_VAULT_PHX_ATA, false, true),
      k(CANONICAL_MINT, false, false),
      k(EMBER_STATE, false, false),
      k(R1_VAULT, true, false),
    ],
    dataB64: approveCheckedData.toString('base64'),
  };
  const rawApproveOtherDelegate: Ix = {
    programId: TOKEN_PROGRAM_ID,
    keys: [
      k(R1_VAULT_PHX_ATA, false, true),
      k(OTHER_DELEGATE, false, false),
      k(R1_VAULT, true, false),
    ],
    dataB64: 'BF9FTAAAAAAA',
  };

  // Expected actions authored directly from transaction parameters (never from the production decoder).
  const createPhxAtaAction: DecodedAction = {
    kind: 'token.account.create',
    detail: `Associated token account for ${CANONICAL_MINT} owned by ${R1_VAULT}`,
  };
  const depositAction: DecodedAction = {
    kind: 'perp.collateral',
    venue: 'phoenix',
    direction: 'deposit',
    asset: USDC_ASSET,
    amount: '5',
    account: R1_TRADER_PDA,
  };
  const openAction: DecodedAction = {
    kind: 'perp.open',
    venue: 'phoenix',
    market: 'SOL',
    side: 'short',
    sizeBase: '0.01',
    limitPrice: '56.1',
    settle: 'sync',
    account: R1_TRADER_PDA,
  };
  const closeAction: DecodedAction = {
    kind: 'perp.close',
    venue: 'phoenix',
    market: 'SOL',
    side: 'short',
    sizeBase: '0.01',
    limitPrice: '59.43',
    settle: 'sync',
    account: R1_TRADER_PDA,
  };
  const withdrawAction: DecodedAction = {
    kind: 'perp.collateral',
    venue: 'phoenix',
    direction: 'withdraw',
    asset: USDC_ASSET,
    amount: '4.998495',
    account: R1_TRADER_PDA,
  };
  const otherDelegateApproveAction: DecodedAction = {
    kind: 'token.authority',
    op: 'approve',
    account: R1_VAULT_PHX_ATA,
    to: OTHER_DELEGATE,
  };
  const standaloneEmberApproveAction: DecodedAction = {
    kind: 'token.authority',
    op: 'approve',
    account: R1_VAULT_PHX_ATA,
    to: EMBER_STATE,
  };

  const makeStoredMessage = (spec: {
    name: string;
    step: string;
    source: 'proof/ven07.json' | 'compiledVaultMessageVariant';
    transactionIndex: string;
    createSignature?: string;
    executeSignature?: string;
    expectedPayloadSha256?: string;
    rawInstructions: readonly Ix[];
    expectedActions: DecodedAction[];
    expectedFlags: RiskFlag[];
  }): Ven07StoredMessageCase => {
    const compact = compileCompactVaultMessage(spec.rawInstructions, R1_VAULT);
    const payloadSha256 = sha256(compact);
    if (spec.expectedPayloadSha256 && payloadSha256 !== spec.expectedPayloadSha256) {
      throw new Error(`Compiled payload hash mismatch for ${spec.name}: got ${payloadSha256}`);
    }
    const inputs = decompileCompactVaultMessage(compact);
    return {
      name: spec.name,
      step: spec.step,
      source: spec.source,
      transactionIndex: spec.transactionIndex,
      ...(spec.createSignature ? { createSignature: spec.createSignature } : {}),
      ...(spec.executeSignature ? { executeSignature: spec.executeSignature } : {}),
      payloadSha256,
      encoding: 'compact',
      compactHex: Buffer.from(compact).toString('hex'),
      inputs,
      expectedActions: spec.expectedActions,
      expectedFlags: spec.expectedFlags,
    };
  };

  const msgDeposit = makeStoredMessage({
    name: 'ven07_msg_deposit',
    step: 'deposit-create',
    source: 'proof/ven07.json',
    transactionIndex: '24',
    createSignature: '5hHbNNhAXmickySWr1Zr22b8HFtTnKXAUeed7Jk3DYRoPsRLfmHynNB1xVgmQ1YnNTEcfiezWbt6U4HNU5pbEUYp',
    executeSignature: '5vG628xhmJQjsAHu7hUqgR5Vo5TuZZoegoUqvpHpXnGVbnggyGGhxHzeovPW8SSjqqmzJLdrBiAUUjQoa1CvnbVk',
    expectedPayloadSha256: '86570f0f2d552c751a35ba4822dcc81487d22e2a55f069fcd7941c2e2b1f0901',
    rawInstructions: [rawCreatePhxAta, rawEmberDeposit, rawDepositFunds],
    expectedActions: [createPhxAtaAction, depositAction],
    expectedFlags: [],
  });
  const msgOpen = makeStoredMessage({
    name: 'ven07_msg_open',
    step: 'open-create',
    source: 'proof/ven07.json',
    transactionIndex: '25',
    createSignature: '3cuUqa6x2mcjfwWKu54Uq6cpKup7vW3eFZGrh4g39kssJTsMyayPpWRnrSGY4SPN6xYKMMFrmWAfp4PeQwkYkAho',
    executeSignature: 'HYiAKGXKA94bb2J8nuN599jqXEe7KQFLePyDTH35gih5gBMB6RRQDgjacQKnfGWFgJ41c4n28o2N65cxtaAug5L',
    expectedPayloadSha256: '529807de705c68530ca20019a607cee5a050cdb267cfedf44d143f324bbdda9d',
    rawInstructions: [rawOpenSolShort],
    expectedActions: [openAction],
    expectedFlags: [],
  });
  const msgClose = makeStoredMessage({
    name: 'ven07_msg_close',
    step: 'close-create',
    source: 'proof/ven07.json',
    transactionIndex: '26',
    createSignature: '47fCxbTdWn4PSL8JYbbNW8MpW8LCP8FdcoNqaaHVQwUuSfgzehwdEdtQbETyvwdHNooZUX3mk2m99ZYM6WdLHTGH',
    executeSignature: '31QMaNN5g7d2zSbBqN3ZYZ1CqcBs1xSDdUtTQCC1CW5Y483t8CjbWyvNRoz6hSCD4VSPKgnczZSGb8YxhKcLix2a',
    expectedPayloadSha256: 'fff8572b84ae8016e306f9e6f57ec6860c742865d6436793f237d4d54ac8f0a1',
    rawInstructions: [rawCloseSolShort],
    expectedActions: [closeAction],
    expectedFlags: [],
  });
  const msgWithdraw = makeStoredMessage({
    name: 'ven07_msg_withdraw',
    step: 'withdraw-create',
    source: 'proof/ven07.json',
    transactionIndex: '27',
    createSignature: '5HifoUuDX3D9B5eQFbWJrfdsaPh7G1YHMcPTx5KSHFbwPFtqtAV4fAtpu7UE3wUKCSMzARsWNsf6vsG4a3NrEzNF',
    executeSignature: 'TRjB5Y2f9qT234dLtN4DTNhEcG8Mqd4B9KEaLQeGg5o4gxmWKwJsotBrf7u2sbAquwGTrnGqsJQhFRnuovMBwuy',
    expectedPayloadSha256: 'f31a060710570b30526a8d9e98dba3623ab523860cd0c7d3d658c64cd9652824',
    rawInstructions: [rawApproveEmber, rawWithdrawFunds, rawEmberWithdraw],
    expectedActions: [withdrawAction],
    expectedFlags: [],
  });
  const msgWithdrawWithPhoenixAta = makeStoredMessage({
    name: 'ven07_msg_withdraw_with_phoenix_ata',
    step: 'withdraw-create-ata-variant',
    source: 'compiledVaultMessageVariant',
    transactionIndex: '27',
    rawInstructions: [rawCreatePhxAta, rawApproveEmber, rawWithdrawFunds, rawEmberWithdraw],
    expectedActions: [createPhxAtaAction, withdrawAction],
    expectedFlags: [],
  });
  const msgWithdrawApproveChecked = makeStoredMessage({
    name: 'ven07_msg_withdraw_approve_checked',
    step: 'withdraw-approve-checked-variant',
    source: 'compiledVaultMessageVariant',
    transactionIndex: '27',
    rawInstructions: [rawApproveCheckedEmber, rawWithdrawFunds, rawEmberWithdraw],
    expectedActions: [withdrawAction],
    expectedFlags: [],
  });
  const msgWithdrawOtherDelegate = makeStoredMessage({
    name: 'ven07_msg_withdraw_other_delegate',
    step: 'withdraw-other-delegate-variant',
    source: 'compiledVaultMessageVariant',
    transactionIndex: '27',
    rawInstructions: [rawApproveOtherDelegate, rawWithdrawFunds, rawEmberWithdraw],
    expectedActions: [otherDelegateApproveAction, withdrawAction, withdrawAction],
    expectedFlags: [delegateFlag(R1_VAULT_PHX_ATA, OTHER_DELEGATE, '4998495')],
  });
  const msgWithdrawStandaloneApprove = makeStoredMessage({
    name: 'ven07_msg_withdraw_standalone_approve',
    step: 'withdraw-standalone-approve-variant',
    source: 'compiledVaultMessageVariant',
    transactionIndex: '27',
    rawInstructions: [rawApproveEmber],
    expectedActions: [standaloneEmberApproveAction],
    expectedFlags: [delegateFlag(R1_VAULT_PHX_ATA, EMBER_STATE, '4998495')],
  });

  const storedMessages: Ven07StoredMessageCase[] = [
    msgDeposit,
    msgOpen,
    msgClose,
    msgWithdraw,
    msgWithdrawWithPhoenixAta,
    msgWithdrawApproveChecked,
    msgWithdrawOtherDelegate,
    msgWithdrawStandaloneApprove,
  ];

  const cases: Ven07Case[] = [
    {
      name: 'ven07_deposit_create_phoenix_ata',
      step: 'deposit-create',
      source: 'proof/ven07.json',
      storedMessage: msgDeposit.name,
      instructionIndex: 0,
      input: msgDeposit.inputs[0]!,
      expected: createPhxAtaAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_deposit_ember_deposit',
      step: 'deposit-create',
      source: 'proof/ven07.json',
      storedMessage: msgDeposit.name,
      instructionIndex: 1,
      input: msgDeposit.inputs[1]!,
      expected: depositAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_deposit_funds',
      step: 'deposit-create',
      source: 'proof/ven07.json',
      storedMessage: msgDeposit.name,
      instructionIndex: 2,
      input: msgDeposit.inputs[2]!,
      expected: depositAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_open_sol_short',
      step: 'open-create',
      source: 'proof/ven07.json',
      storedMessage: msgOpen.name,
      instructionIndex: 0,
      input: msgOpen.inputs[0]!,
      expected: openAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_close_sol_short',
      step: 'close-create',
      source: 'proof/ven07.json',
      storedMessage: msgClose.name,
      instructionIndex: 0,
      input: msgClose.inputs[0]!,
      expected: closeAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_withdraw_approve_ember',
      step: 'withdraw-create',
      source: 'proof/ven07.json',
      storedMessage: msgWithdraw.name,
      instructionIndex: 0,
      input: msgWithdraw.inputs[0]!,
      expected: withdrawAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_withdraw_funds',
      step: 'withdraw-create',
      source: 'proof/ven07.json',
      storedMessage: msgWithdraw.name,
      instructionIndex: 1,
      input: msgWithdraw.inputs[1]!,
      expected: withdrawAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_withdraw_ember_withdraw',
      step: 'withdraw-create',
      source: 'proof/ven07.json',
      storedMessage: msgWithdraw.name,
      instructionIndex: 2,
      input: msgWithdraw.inputs[2]!,
      expected: withdrawAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_withdraw_approve_checked_ember',
      step: 'withdraw-approve-checked-variant',
      source: 'compiledVaultMessageVariant',
      storedMessage: msgWithdrawApproveChecked.name,
      instructionIndex: 0,
      input: msgWithdrawApproveChecked.inputs[0]!,
      expected: withdrawAction,
      expectedFlags: [],
    },
    {
      name: 'ven07_withdraw_approve_other_delegate',
      step: 'withdraw-other-delegate-variant',
      source: 'compiledVaultMessageVariant',
      storedMessage: msgWithdrawOtherDelegate.name,
      instructionIndex: 0,
      input: msgWithdrawOtherDelegate.inputs[0]!,
      expected: otherDelegateApproveAction,
      expectedFlags: [delegateFlag(R1_VAULT_PHX_ATA, OTHER_DELEGATE, '4998495')],
    },
  ];

  for (const m of storedMessages) {
    for (const ix of m.inputs) IxSchema.parse(ix);
    for (const action of m.expectedActions) DecodedActionSchema.parse(action);
    for (const flag of m.expectedFlags) RiskFlagSchema.parse(flag);
  }
  for (const c of cases) {
    IxSchema.parse(c.input);
    DecodedActionSchema.parse(c.expected);
    for (const flag of c.expectedFlags) RiskFlagSchema.parse(flag);
  }

  return { storedMessages, cases };
}

export function buildVen07Corpus(): {
  readonly bytes: string;
  readonly singleCases: number;
  readonly storedMessages: number;
  readonly totalCases: number;
  readonly sha256: string;
  readonly byteLength: number;
} {
  const { storedMessages, cases } = buildVen07Cases();
  const document: Ven07DecodeFile = {
    format: 'vectors-decode-v1',
    generatedBy: 'proof/ven07.json mainnet R1 Phoenix Squads proof (compiled vault message corpus)',
    source: 'proof/ven07.json',
    programId: ETERNAL_PROGRAM,
    emberProgramId: EMBER_PROGRAM,
    emberState: EMBER_STATE,
    context: {
      asset: USDC_ASSET,
      canonicalMint: CANONICAL_MINT,
      multisig: R1_MULTISIG,
      r1Vault: R1_VAULT,
      rig: R1_RIG,
      traderPda: R1_TRADER_PDA,
      vaultUsdcAta: R1_VAULT_USDC_ATA,
      vaultPhoenixAta: R1_VAULT_PHX_ATA,
      solMarket: SOL_MARKET,
    },
    storedMessages,
    cases,
  };
  const bytes = encode(document);
  return {
    bytes,
    singleCases: cases.length,
    storedMessages: storedMessages.length,
    totalCases: cases.length + storedMessages.length,
    sha256: sha256(bytes),
    byteLength: Buffer.byteLength(bytes),
  };
}
