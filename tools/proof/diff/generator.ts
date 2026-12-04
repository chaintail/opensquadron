import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js';
import * as splToken from '@solana/spl-token';
import { createMemoInstruction } from '@solana/spl-memo';
import * as squadsSdk from '@sqds/multisig';
import type { AssetRef } from '@opensquadron/contracts';
import { buildJupiterCloseIx, buildJupiterOpenIx } from './jupiter-builder.ts';
import type { JupiterMarket, JupiterSide } from './jupiter-builder.ts';
import { DeterministicRng, labeledPublicKey, offCurvePublicKey } from './prng.ts';

export interface LookupTableSpec {
  key: string;
  addresses: string[];
}

export interface SerializedDecodeContext {
  assets: Record<string, AssetRef>;
  tokenAccounts: Record<string, AssetRef>;
}

export interface GeneratedMessageCase {
  id: string;
  category: string;
  encoding: 'borsh' | 'compact';
  messageHex: string;
  lookupTables: LookupTableSpec[];
  context: SerializedDecodeContext;
  expectDecompileError?: boolean;
}

export interface GeneratedCorpus {
  format: 'opensquadron-diff-corpus-v1';
  seed: string;
  count: number;
  categories: Record<string, number>;
  cases: GeneratedMessageCase[];
}

const CORPUS_SEED = 'opensquadron:qa-02:v1';
const BLOCKHASH = labeledPublicKey('blockhash').toBase58();
const COMPUTE_BUDGET_PROGRAM_ID = ComputeBudgetProgram.programId;
const MEMO_PROGRAMS = [
  'Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
] as const;

const KNOWN_RESERVED_PROGRAMS = new Set<string>([
  SystemProgram.programId.toBase58(),
  splToken.TOKEN_PROGRAM_ID.toBase58(),
  splToken.TOKEN_2022_PROGRAM_ID.toBase58(),
  splToken.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  COMPUTE_BUDGET_PROGRAM_ID.toBase58(),
  ...MEMO_PROGRAMS,
  'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu',
  'EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB',
  'Stake11111111111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
]);

const BOUNDARY_U64S: readonly bigint[] = [
  0n,
  1n,
  10n,
  999n,
  1_000_000n,
  1_234_567_890n,
  9_007_199_254_740_991n,
  9_007_199_254_740_993n,
  18_446_744_073_709_551_614n,
  18_446_744_073_709_551_615n,
];

const NONZERO_U64S: readonly bigint[] = BOUNDARY_U64S.filter(v => v > 0n);

function emptyContext(): SerializedDecodeContext {
  return { assets: {}, tokenAccounts: {} };
}

function mergeContext(a: SerializedDecodeContext, b: SerializedDecodeContext): SerializedDecodeContext {
  return {
    assets: { ...a.assets, ...b.assets },
    tokenAccounts: { ...a.tokenAccounts, ...b.tokenAccounts },
  };
}

function makeLookupTable(key: PublicKey, addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({
    key,
    state: {
      deactivationSlot: 18_446_744_073_709_551_615n,
      lastExtendedSlot: 0,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses,
    },
  });
}

function compileStoredMessage(
  vault: PublicKey,
  instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[],
  encoding: 'borsh' | 'compact',
): string {
  const txMessage = new TransactionMessage({
    payerKey: vault,
    recentBlockhash: BLOCKHASH,
    instructions,
  });
  const compactBytes = Buffer.from(
    squadsSdk.utils.transactionMessageToMultisigTransactionMessageBytes({
      message: txMessage,
      addressLookupTableAccounts: tables,
      vaultPda: vault,
    }),
  );
  if (encoding === 'compact') {
    return compactBytes.toString('hex');
  }
  const [compact, consumed] = squadsSdk.types.transactionMessageBeet.deserialize(compactBytes);
  if (consumed !== compactBytes.length) {
    throw new Error(`Compact message deserialize consumed ${consumed} of ${compactBytes.length} bytes`);
  }
  const stored: squadsSdk.generated.VaultTransactionMessage = {
    ...compact,
    instructions: compact.instructions.map(ix => ({
      ...ix,
      accountIndexes: Uint8Array.from(ix.accountIndexes),
      data: Uint8Array.from(ix.data),
    })),
    addressTableLookups: compact.addressTableLookups.map(lookup => ({
      ...lookup,
      writableIndexes: Uint8Array.from(lookup.writableIndexes),
      readonlyIndexes: Uint8Array.from(lookup.readonlyIndexes),
    })),
  };
  const [borshBytes] = squadsSdk.generated.vaultTransactionMessageBeet.serialize(stored);
  return Buffer.from(borshBytes).toString('hex');
}

function rawU32Le(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
}

function rawU64Le(value: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(value, 0);
  return b;
}

function rawBincodeString(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  return Buffer.concat([rawU64Le(BigInt(utf8.length)), utf8]);
}

function pickAmount(rng: DeterministicRng, nonZero = false): bigint {
  const pool = nonZero ? NONZERO_U64S : BOUNDARY_U64S;
  if (rng.nextInt(2) === 0) return rng.pick(pool);
  const v = rng.nextU64();
  return nonZero && v === 0n ? 1n : v;
}

function randomUnregisteredProgram(rng: DeterministicRng, index: number): PublicKey {
  for (let attempt = 0; attempt < 16; attempt++) {
    const key = labeledPublicKey(`unregistered-program:${index}:${attempt}:${rng.nextU64()}`);
    if (!KNOWN_RESERVED_PROGRAMS.has(key.toBase58())) return key;
  }
  throw new Error('Failed to derive unregistered program address');
}

export async function generateCorpus(): Promise<GeneratedCorpus> {
  const rng = new DeterministicRng(CORPUS_SEED);
  const vaults = Array.from({ length: 12 }, (_, i) => offCurvePublicKey(`vault-${i}`));
  const accounts = Array.from({ length: 48 }, (_, i) => labeledPublicKey(`acct-${i}`));
  const mints = Array.from({ length: 16 }, (_, i) => labeledPublicKey(`mint-${i}`));
  const multisigAuths = Array.from({ length: 6 }, (_, i) => labeledPublicKey(`msig-auth-${i}`));
  const signers = Array.from({ length: 8 }, (_, i) => labeledPublicKey(`signer-${i}`));
  const symbols = ['USDC', 'USDT', 'WSOL', 'WBTC', 'WETH', 'JUP', 'BONK', undefined] as const;
  const decimalsPool = [0, 2, 6, 8, 9, 18] as const;
  const seeds = ['treasury', 'vault-0', 'ops_2026', 'hedge', 'cafe', 'a', '12345678901234567890123456789012'] as const;
  const markets: readonly JupiterMarket[] = ['SOL', 'BTC', 'ETH'];
  const sides: readonly JupiterSide[] = ['short', 'long'];

  const cases: GeneratedMessageCase[] = [];
  const categories: Record<string, number> = {};

  function pushCase(
    category: string,
    vault: PublicKey,
    instructions: TransactionInstruction[],
    tables: AddressLookupTableAccount[] = [],
    context: SerializedDecodeContext = emptyContext(),
  ): void {
    const num = cases.length + 1;
    const encoding: 'borsh' | 'compact' = num % 2 === 1 ? 'borsh' : 'compact';
    const messageHex = compileStoredMessage(vault, instructions, tables, encoding);
    const id = `msg-${String(num).padStart(3, '0')}`;
    cases.push({
      id,
      category,
      encoding,
      messageHex,
      lookupTables: tables.map(t => ({
        key: t.key.toBase58(),
        addresses: t.state.addresses.map(a => a.toBase58()),
      })),
      context,
    });
    categories[category] = (categories[category] ?? 0) + 1;
  }

  function buildSystemIx(variant: number, vault: PublicKey): TransactionInstruction {
    const to = rng.pick(accounts);
    const base = rng.pick(accounts);
    const owner = rng.bool() ? splToken.TOKEN_PROGRAM_ID : rng.pick(accounts);
    const seed = rng.pick(seeds);
    switch (variant) {
      case 0: // transfer
        return SystemProgram.transfer({ fromPubkey: vault, toPubkey: to, lamports: pickAmount(rng) });
      case 1: { // transferWithSeed (raw so full u64 range is exercised)
        const data = Buffer.concat([rawU32Le(11), rawU64Le(pickAmount(rng)), rawBincodeString(seed), owner.toBuffer()]);
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: vault, isSigner: false, isWritable: true },
            { pubkey: base, isSigner: true, isWritable: false },
            { pubkey: to, isSigner: false, isWritable: true },
          ],
          data,
        });
      }
      case 2: { // createAccount (raw so >2^53 lamports works cleanly too)
        const rent = pickAmount(rng);
        const space = BigInt(rng.nextInt(10_240));
        const data = Buffer.concat([rawU32Le(0), rawU64Le(rent), rawU64Le(space), owner.toBuffer()]);
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: vault, isSigner: true, isWritable: true },
            { pubkey: to, isSigner: true, isWritable: true },
          ],
          data,
        });
      }
      case 3: { // createAccountWithSeed
        const rent = pickAmount(rng);
        const space = BigInt(rng.nextInt(4096));
        const data = Buffer.concat([
          rawU32Le(3),
          base.toBuffer(),
          rawBincodeString(seed),
          rawU64Le(rent),
          rawU64Le(space),
          owner.toBuffer(),
        ]);
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: vault, isSigner: true, isWritable: true },
            { pubkey: to, isSigner: false, isWritable: true },
            { pubkey: base, isSigner: true, isWritable: false },
          ],
          data,
        });
      }
      case 4: { // assign (takeover or no-op to System)
        const target = rng.nextInt(4) === 0 ? SystemProgram.programId : owner;
        return SystemProgram.assign({ accountPubkey: vault, programId: target });
      }
      case 5: { // assignWithSeed
        const target = rng.nextInt(4) === 0 ? SystemProgram.programId : owner;
        const data = Buffer.concat([rawU32Le(10), base.toBuffer(), rawBincodeString(seed), target.toBuffer()]);
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: vault, isSigner: false, isWritable: true },
            { pubkey: base, isSigner: true, isWritable: false },
          ],
          data,
        });
      }
      case 6: { // allocate (space 0 no-op or >0 takeover)
        const space = rng.nextInt(4) === 0 ? 0 : 1 + rng.nextInt(2048);
        return SystemProgram.allocate({ accountPubkey: vault, space });
      }
      case 7: { // allocateWithSeed
        const target = rng.nextInt(3) === 0 ? SystemProgram.programId : owner;
        const space = rng.nextInt(3) === 0 ? 0n : BigInt(1 + rng.nextInt(2048));
        const data = Buffer.concat([rawU32Le(9), base.toBuffer(), rawBincodeString(seed), rawU64Le(space), target.toBuffer()]);
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: vault, isSigner: false, isWritable: true },
            { pubkey: base, isSigner: true, isWritable: false },
          ],
          data,
        });
      }
      default: { // malformed System: truncated or unknown tag >= 13 or missing keys
        const badKind = rng.nextInt(3);
        if (badKind === 0) {
          return new TransactionInstruction({
            programId: SystemProgram.programId,
            keys: [{ pubkey: vault, isSigner: true, isWritable: true }],
            data: Buffer.from([2, 0, 0, 0, 1, 0, 0]),
          });
        }
        if (badKind === 1) {
          return new TransactionInstruction({
            programId: SystemProgram.programId,
            keys: [{ pubkey: vault, isSigner: true, isWritable: true }],
            data: rawU32Le(13 + rng.nextInt(200)),
          });
        }
        return new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [{ pubkey: vault, isSigner: true, isWritable: true }],
          data: Buffer.concat([rawU32Le(2), rawU64Le(42n)]),
        });
      }
    }
  }

  function buildTokenIx(
    variant: number,
    vault: PublicKey,
    program: PublicKey,
  ): { ix: TransactionInstruction; context: SerializedDecodeContext } {
    const src = rng.pick(accounts);
    let dst = rng.pick(accounts);
    if (dst.equals(src)) dst = labeledPublicKey(`dst-alt:${src.toBase58()}`);
    const mint = rng.pick(mints);
    const delegate = rng.pick(accounts);
    const decimals = rng.pick(decimalsPool);
    const symbol = rng.pick(symbols);
    const asset: AssetRef = symbol ? { mint: mint.toBase58(), symbol, decimals } : { mint: mint.toBase58(), decimals };
    const useMultisig = rng.nextInt(4) === 0;
    const owner = useMultisig ? rng.pick(multisigAuths) : vault;
    const multiSigners = useMultisig ? [signers[0]!, signers[1]!] : [];
    const amount = pickAmount(rng);

    switch (variant) {
      case 0: { // unchecked transfer with valid context
        const ix = splToken.createTransferInstruction(src, dst, owner, amount, multiSigners, program);
        const context: SerializedDecodeContext = {
          assets: {},
          tokenAccounts: rng.bool()
            ? { [src.toBase58()]: asset, [dst.toBase58()]: asset }
            : { [src.toBase58()]: asset },
        };
        return { ix, context };
      }
      case 1: { // unchecked transfer missing or conflicting metadata -> fail closed unknown
        const ix = splToken.createTransferInstruction(src, dst, owner, amount, multiSigners, program);
        const conflict = rng.bool();
        const context: SerializedDecodeContext = conflict
          ? {
              assets: {},
              tokenAccounts: {
                [src.toBase58()]: asset,
                [dst.toBase58()]: { mint: mint.toBase58(), decimals: (decimals + 1) % 19 },
              },
            }
          : emptyContext();
        return { ix, context };
      }
      case 2: { // transferChecked (with or without symbol context, plus decimals 255 edge)
        const dec = rng.nextInt(10) === 0 ? 255 : decimals;
        const checkedAsset: AssetRef = symbol ? { mint: mint.toBase58(), symbol, decimals: dec } : { mint: mint.toBase58(), decimals: dec };
        const ix = splToken.createTransferCheckedInstruction(src, mint, dst, owner, amount, dec, multiSigners, program);
        const includeAsset = rng.bool();
        const context: SerializedDecodeContext = {
          assets: includeAsset ? { [mint.toBase58()]: checkedAsset } : {},
          tokenAccounts: rng.bool() ? { [src.toBase58()]: checkedAsset, [dst.toBase58()]: checkedAsset } : {},
        };
        return { ix, context };
      }
      case 3: { // transferChecked mismatched metadata -> fail closed unknown
        const ix = splToken.createTransferCheckedInstruction(src, mint, dst, owner, amount, decimals, multiSigners, program);
        const wrongDecimals = (decimals + 3) % 19;
        const mismatchAsset: AssetRef = { mint: mint.toBase58(), symbol: 'MISMATCH', decimals: wrongDecimals };
        const context: SerializedDecodeContext = rng.bool()
          ? { assets: { [mint.toBase58()]: mismatchAsset }, tokenAccounts: {} }
          : { assets: {}, tokenAccounts: { [dst.toBase58()]: mismatchAsset } };
        return { ix, context };
      }
      case 4: { // approve
        const ix = splToken.createApproveInstruction(src, delegate, owner, amount, multiSigners, program);
        return { ix, context: emptyContext() };
      }
      case 5: { // approveChecked
        const ix = splToken.createApproveCheckedInstruction(src, mint, delegate, owner, amount, decimals, multiSigners, program);
        const context: SerializedDecodeContext = rng.bool()
          ? { assets: { [mint.toBase58()]: asset }, tokenAccounts: {} }
          : emptyContext();
        return { ix, context };
      }
      case 6: { // setAuthority (base types 0..3, new authority or null)
        const authType = rng.nextInt(4) as splToken.AuthorityType;
        const newAuth = rng.bool() ? delegate : null;
        const targetAccount = authType <= 1 ? mint : src;
        const ix = splToken.createSetAuthorityInstruction(targetAccount, owner, authType, newAuth, multiSigners, program);
        return { ix, context: emptyContext() };
      }
      case 7: { // closeAccount
        const ix = splToken.createCloseAccountInstruction(src, dst, owner, multiSigners, program);
        return { ix, context: emptyContext() };
      }
      case 8: { // initializeAccount / 2 / 3
        const initKind = rng.nextInt(3);
        const ix = initKind === 0
          ? splToken.createInitializeAccountInstruction(src, mint, vault, program)
          : initKind === 1
            ? splToken.createInitializeAccount2Instruction(src, mint, vault, program)
            : splToken.createInitializeAccount3Instruction(src, mint, vault, program);
        return { ix, context: emptyContext() };
      }
      default: { // Token-2022 extension tags or malformed token layout -> fail closed unknown
        const ext = program.equals(splToken.TOKEN_2022_PROGRAM_ID) && rng.bool();
        if (ext) {
          const extTag = rng.pick([26, 27, 30, 35, 38, 42]);
          return {
            ix: new TransactionInstruction({
              programId: program,
              keys: [
                { pubkey: src, isSigner: false, isWritable: true },
                { pubkey: mint, isSigner: false, isWritable: false },
                { pubkey: vault, isSigner: true, isWritable: false },
              ],
              data: Buffer.from([extTag, 1, 0, 2]),
            }),
            context: emptyContext(),
          };
        }
        const malformedMode = rng.nextInt(4);
        if (malformedMode === 0) {
          // truncated transferChecked
          return {
            ix: new TransactionInstruction({
              programId: program,
              keys: [
                { pubkey: src, isSigner: false, isWritable: true },
                { pubkey: mint, isSigner: false, isWritable: false },
                { pubkey: dst, isSigner: false, isWritable: true },
                { pubkey: vault, isSigner: true, isWritable: false },
              ],
              data: Buffer.from([12, 1, 0, 0, 0]),
            }),
            context: emptyContext(),
          };
        }
        if (malformedMode === 1) {
          // extra trailing byte on transferChecked
          const valid = splToken.createTransferCheckedInstruction(src, mint, dst, vault, 100n, 6, [], program);
          return {
            ix: new TransactionInstruction({
              programId: program,
              keys: valid.keys,
              data: Buffer.concat([valid.data, Buffer.from([0])]),
            }),
            context: emptyContext(),
          };
        }
        if (malformedMode === 2) {
          // invalid option tag on setAuthority
          return {
            ix: new TransactionInstruction({
              programId: program,
              keys: [
                { pubkey: src, isSigner: false, isWritable: true },
                { pubkey: vault, isSigner: true, isWritable: false },
              ],
              data: Buffer.from([6, 2, 2]),
            }),
            context: emptyContext(),
          };
        }
        // missing required accounts on closeAccount
        return {
          ix: new TransactionInstruction({
            programId: program,
            keys: [{ pubkey: src, isSigner: false, isWritable: true }],
            data: Buffer.from([9]),
          }),
          context: emptyContext(),
        };
      }
    }
  }

  function buildAtaIx(
    tamper: boolean,
    vault: PublicKey,
  ): { ix: TransactionInstruction; context: SerializedDecodeContext } {
    const program = rng.bool() ? splToken.TOKEN_PROGRAM_ID : splToken.TOKEN_2022_PROGRAM_ID;
    const owner = rng.bool() ? vault : rng.pick(accounts);
    const mint = rng.pick(mints);
    const ata = splToken.getAssociatedTokenAddressSync(mint, owner, true, program, splToken.ASSOCIATED_TOKEN_PROGRAM_ID);
    const idempotent = rng.bool();
    const symbol = rng.pick(symbols);
    const asset: AssetRef = symbol ? { mint: mint.toBase58(), symbol, decimals: 6 } : { mint: mint.toBase58(), decimals: 6 };
    const context: SerializedDecodeContext = rng.bool()
      ? { assets: { [mint.toBase58()]: asset }, tokenAccounts: {} }
      : emptyContext();

    if (!tamper) {
      const ix = idempotent
        ? splToken.createAssociatedTokenAccountIdempotentInstruction(vault, ata, owner, mint, program)
        : splToken.createAssociatedTokenAccountInstruction(vault, ata, owner, mint, program);
      if (!idempotent && rng.bool()) {
        // Explicit byte 0 encoding vs empty buffer: both valid ATA Create encodings.
        return {
          ix: new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data: Buffer.from([0]) }),
          context,
        };
      }
      return { ix, context };
    }

    const baseIx = splToken.createAssociatedTokenAccountInstruction(vault, ata, owner, mint, program);
    const mode = rng.nextInt(5);
    const keys = baseIx.keys.map(k => ({ ...k }));
    if (mode === 0) keys[1] = { ...keys[1]!, pubkey: rng.pick(accounts) };
    else if (mode === 1) keys[4] = { ...keys[4]!, pubkey: splToken.TOKEN_PROGRAM_ID };
    else if (mode === 2) keys[5] = { ...keys[5]!, pubkey: SystemProgram.programId };
    else if (mode === 3) {
      return {
        ix: new TransactionInstruction({ programId: baseIx.programId, keys, data: Buffer.from([2]) }),
        context,
      };
    } else {
      return {
        ix: new TransactionInstruction({ programId: baseIx.programId, keys: keys.slice(0, 5), data: Buffer.alloc(0) }),
        context,
      };
    }
    return { ix: new TransactionInstruction({ programId: baseIx.programId, keys, data: baseIx.data }), context };
  }

  function buildComputeIx(variant: number): TransactionInstruction {
    switch (variant) {
      case 0:
        return ComputeBudgetProgram.requestHeapFrame({ bytes: (1 + rng.nextInt(256)) * 1024 });
      case 1:
        return ComputeBudgetProgram.setComputeUnitLimit({ units: 10_000 + rng.nextInt(1_390_000) });
      case 2:
        return ComputeBudgetProgram.setComputeUnitPrice({ microLamports: pickAmount(rng) });
      case 3:
        return new TransactionInstruction({
          programId: COMPUTE_BUDGET_PROGRAM_ID,
          keys: [],
          data: Buffer.concat([Buffer.from([4]), rawU32Le(1024 + rng.nextInt(64_000_000))]),
        });
      default: { // malformed compute budget (truncated or unknown tag)
        if (rng.bool()) {
          return new TransactionInstruction({
            programId: COMPUTE_BUDGET_PROGRAM_ID,
            keys: [],
            data: Buffer.from([rng.pick([1, 2, 3, 4]), 1, 2]),
          });
        }
        return new TransactionInstruction({
          programId: COMPUTE_BUDGET_PROGRAM_ID,
          keys: [],
          data: Buffer.from([rng.pick([0, 5, 6, 255]), 1, 0, 0, 0]),
        });
      }
    }
  }

  function buildMemoIx(index: number, vault: PublicKey): TransactionInstruction {
    const programId = new PublicKey(MEMO_PROGRAMS[index % MEMO_PROGRAMS.length]!);
    const mode = index % 10;
    const signerKeys = rng.bool()
      ? [{ pubkey: vault, isSigner: true, isWritable: false }]
      : [];
    if (mode === 9) {
      // Invalid UTF-8 sequences -> fail closed unknown
      const badBytes = rng.pick([
        Buffer.from([0xff]),
        Buffer.from([0xc3, 0x28]),
        Buffer.from([0xe2, 0x82]),
        Buffer.from([0xf0, 0x90, 0x80]),
      ]);
      return new TransactionInstruction({ programId, keys: signerKeys, data: badBytes });
    }
    const textPool = [
      '',
      `agent:run-${String(index).padStart(4, '0')}`,
      `Treasury payment #${index}`,
      'Treasury • café • 東京 🚀\nLine 2',
      '{to} $9 {amount} literal braces',
      '\uFEFFLeading BOM note',
      '\uFEFF\uFEFFDouble BOM note',
      'Interior\uFEFFBOM note',
      'Tab\tQuote"Backslash\\Control',
    ];
    const text = textPool[mode]!;
    if (programId.toBase58() === MEMO_PROGRAMS[0] && signerKeys.length === 0) {
      return createMemoInstruction(text, []);
    }
    return new TransactionInstruction({ programId, keys: signerKeys, data: Buffer.from(text, 'utf8') });
  }

  function buildJupiterIx(index: number, vault: PublicKey): TransactionInstruction {
    const market = markets[index % markets.length]!;
    const side = sides[Math.floor(index / markets.length) % sides.length]!;
    const counter = pickAmount(rng);
    const price = pickAmount(rng, true);
    const size = pickAmount(rng, true);
    const collateral = pickAmount(rng, true);
    const kind = index % 5;

    if (kind === 0 || kind === 1) {
      return buildJupiterOpenIx({
        owner: vault,
        market,
        side,
        sizeUsdDelta: size,
        collateralTokenDelta: collateral,
        priceSlippage: price,
        counter,
      });
    }
    if (kind === 2) {
      return buildJupiterCloseIx({
        owner: vault,
        market,
        side,
        collateralUsdDelta: 0n,
        sizeUsdDelta: 0n,
        priceSlippage: price,
        entirePosition: true,
        counter,
      });
    }
    if (kind === 3) {
      return buildJupiterCloseIx({
        owner: vault,
        market,
        side,
        collateralUsdDelta: 0n,
        sizeUsdDelta: size,
        priceSlippage: price,
        entirePosition: false,
        counter,
      });
    }

    // Tampered fail-closed Jupiter cases (both TS and Kotlin must emit unknown)
    const tamperMode = Math.floor(index / 5) % 11;
    if (tamperMode === 0) {
      return buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: collateral,
        priceSlippage: price, counter, jupiterMinimumOut: 1n,
      });
    }
    if (tamperMode === 1) {
      return buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: 0n, collateralTokenDelta: collateral,
        priceSlippage: price, counter,
      });
    }
    if (tamperMode === 2) {
      return buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: 0n,
        priceSlippage: price, counter,
      });
    }
    if (tamperMode === 3) {
      return buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: collateral,
        priceSlippage: 0n, counter,
      });
    }
    if (tamperMode === 4) {
      return buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: collateral,
        priceSlippage: price, counter, sideTagOverride: side === 'long' ? 2 : 1,
      });
    }
    if (tamperMode === 5) {
      return buildJupiterCloseIx({
        owner: vault, market, side, collateralUsdDelta: 0n, sizeUsdDelta: 0n,
        priceSlippage: price, entirePosition: null, counter,
      });
    }
    if (tamperMode === 6) {
      return buildJupiterCloseIx({
        owner: vault, market, side, collateralUsdDelta: 0n, sizeUsdDelta: size,
        priceSlippage: price, entirePosition: true, counter,
      });
    }
    if (tamperMode === 7) {
      return buildJupiterCloseIx({
        owner: vault, market, side, collateralUsdDelta: 1n, sizeUsdDelta: 0n,
        priceSlippage: price, entirePosition: true, counter,
      });
    }
    if (tamperMode === 8) {
      const ix = buildJupiterOpenIx({
        owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: collateral,
        priceSlippage: price, counter,
      });
      // Flip position writable flag (slot 4)
      ix.keys[4] = { ...ix.keys[4]!, isWritable: false };
      return ix;
    }
    if (tamperMode === 9) {
      const ix = buildJupiterCloseIx({
        owner: vault, market, side, collateralUsdDelta: 0n, sizeUsdDelta: size,
        priceSlippage: price, entirePosition: false, counter,
      });
      // Substitute pool address (slot 3)
      ix.keys[3] = { ...ix.keys[3]!, pubkey: rng.pick(accounts) };
      return ix;
    }
    // Truncated or extra byte
    const ix = buildJupiterOpenIx({
      owner: vault, market, side, sizeUsdDelta: size, collateralTokenDelta: collateral,
      priceSlippage: price, counter,
    });
    return new TransactionInstruction({
      programId: ix.programId,
      keys: ix.keys,
      data: rng.bool() ? ix.data.subarray(0, ix.data.length - 1) : Buffer.concat([ix.data, Buffer.from([0])]),
    });
  }

  function buildUnknownIx(index: number, vault: PublicKey): TransactionInstruction {
    const programId = randomUnregisteredProgram(rng, index);
    const keyCount = rng.nextInt(5);
    const keys = Array.from({ length: keyCount }, (_, k) => ({
      pubkey: k === 0 && rng.bool() ? vault : rng.pick(accounts),
      isSigner: k === 0 && rng.bool(),
      isWritable: rng.bool(),
    }));
    const length = rng.pick([0, 1, 8, 32, 33, 48, 128, 260]);
    return new TransactionInstruction({ programId, keys, data: Buffer.from(rng.bytes(length)) });
  }

  // ---- 1. System Program (65 messages) ----
  for (let i = 0; i < 65; i++) {
    const vault = vaults[i % vaults.length]!;
    const variant = i < 56 ? i % 8 : 8;
    pushCase('system', vault, [buildSystemIx(variant, vault)]);
  }

  // ---- 2. SPL Token Program (80 messages) ----
  for (let i = 0; i < 80; i++) {
    const vault = vaults[i % vaults.length]!;
    const variant = i < 70 ? i % 9 : 9;
    const { ix, context } = buildTokenIx(variant, vault, splToken.TOKEN_PROGRAM_ID);
    pushCase('token', vault, [ix], [], context);
  }

  // ---- 3. Token-2022 Program (65 messages) ----
  for (let i = 0; i < 65; i++) {
    const vault = vaults[i % vaults.length]!;
    const variant = i < 52 ? i % 9 : 9;
    const { ix, context } = buildTokenIx(variant, vault, splToken.TOKEN_2022_PROGRAM_ID);
    pushCase('token-2022', vault, [ix], [], context);
  }

  // ---- 4. Associated Token Account Program (40 messages) ----
  for (let i = 0; i < 40; i++) {
    const vault = vaults[i % vaults.length]!;
    const tamper = i >= 28;
    const { ix, context } = buildAtaIx(tamper, vault);
    pushCase('ata', vault, [ix], [], context);
  }

  // ---- 5. ComputeBudget Program (35 messages) ----
  for (let i = 0; i < 35; i++) {
    const vault = vaults[i % vaults.length]!;
    const variant = i < 28 ? i % 4 : 4;
    pushCase('compute-budget', vault, [buildComputeIx(variant)]);
  }

  // ---- 6. Memo Programs — all 3 IDs (40 messages) ----
  for (let i = 0; i < 40; i++) {
    const vault = vaults[i % vaults.length]!;
    pushCase('memo', vault, [buildMemoIx(i, vault)]);
  }

  // ---- 7. Jupiter Perps Requests (70 messages) ----
  for (let i = 0; i < 70; i++) {
    const vault = vaults[i % vaults.length]!;
    pushCase('jupiter', vault, [buildJupiterIx(i, vault)]);
  }

  // ---- 8. Unregistered / Unknown Programs (35 messages) ----
  for (let i = 0; i < 35; i++) {
    const vault = vaults[i % vaults.length]!;
    pushCase('unknown', vault, [buildUnknownIx(i, vault)]);
  }

  // ---- 9. Multi-instruction Bundles + Address Lookup Tables (70 messages) ----
  for (let i = 0; i < 70; i++) {
    const vault = vaults[i % vaults.length]!;
    if (i === 0) {
      // Empty message (0 instructions)
      pushCase('bundle', vault, [], []);
      continue;
    }
    const instructions: TransactionInstruction[] = [];
    let context = emptyContext();
    const pattern = i % 7;

    if (pattern === 0) {
      // ComputeBudget + ATA + SPL Token Transfer + Memo
      instructions.push(buildComputeIx(1), buildComputeIx(2));
      const ata = buildAtaIx(false, vault);
      const tok = buildTokenIx(2, vault, splToken.TOKEN_PROGRAM_ID);
      context = mergeContext(ata.context, tok.context);
      instructions.push(ata.ix, tok.ix, buildMemoIx(i, vault));
    } else if (pattern === 1) {
      // ComputeBudget + Jupiter Open + Memo
      instructions.push(buildComputeIx(1), buildJupiterIx(i * 5, vault), buildMemoIx(i, vault));
    } else if (pattern === 2) {
      // ComputeBudget + Jupiter Close (full or partial) + SOL transfer + Memo
      instructions.push(
        buildComputeIx(2),
        buildJupiterIx(i * 5 + (i % 2 === 0 ? 2 : 3), vault),
        buildSystemIx(0, vault),
        buildMemoIx(i, vault),
      );
    } else if (pattern === 3) {
      // Danger-flag ordering bundle: Assign + SetAuthority + Approve + CloseAccount + Unknown
      const t1 = buildTokenIx(6, vault, splToken.TOKEN_PROGRAM_ID);
      const t2 = buildTokenIx(4, vault, splToken.TOKEN_2022_PROGRAM_ID);
      const t3 = buildTokenIx(7, vault, splToken.TOKEN_PROGRAM_ID);
      context = mergeContext(mergeContext(t1.context, t2.context), t3.context);
      instructions.push(buildSystemIx(4, vault), t1.ix, t2.ix, t3.ix, buildUnknownIx(100 + i, vault));
    } else if (pattern === 4) {
      // Lookup-table-heavy bundle with 1 table loading both program IDs and accounts
      const unk = buildUnknownIx(200 + i, vault);
      const sys = buildSystemIx(0, vault);
      const tok = buildTokenIx(0, vault, splToken.TOKEN_PROGRAM_ID);
      context = tok.context;
      instructions.push(buildComputeIx(0), unk, sys, tok.ix);
      const tableAddrs: PublicKey[] = [
        labeledPublicKey(`lut-unused-${i}`),
        unk.programId,
        ...unk.keys.filter(k => !k.isSigner).map(k => k.pubkey),
        ...sys.keys.filter(k => !k.isSigner).map(k => k.pubkey),
        ...tok.ix.keys.filter(k => !k.isSigner).map(k => k.pubkey),
      ];
      const dedup = [...new Map(tableAddrs.map(k => [k.toBase58(), k])).values()];
      const table = makeLookupTable(labeledPublicKey(`lut-one-${i}`), dedup);
      pushCase('bundle-lut1', vault, instructions, [table], context);
      continue;
    } else if (pattern === 5) {
      // Two lookup tables with cross-table writable + readonly + loaded program IDs
      const unk1 = buildUnknownIx(300 + i, vault);
      const unk2 = buildUnknownIx(400 + i, vault);
      const tok = buildTokenIx(2, vault, splToken.TOKEN_2022_PROGRAM_ID);
      context = tok.context;
      instructions.push(unk1, tok.ix, unk2, buildMemoIx(i, vault));
      const t1Keys = [
        unk1.programId,
        ...unk1.keys.filter(k => !k.isSigner).map(k => k.pubkey),
        ...tok.ix.keys.filter(k => !k.isSigner && !k.isWritable).map(k => k.pubkey),
      ];
      const t2Keys = [
        unk2.programId,
        ...unk2.keys.filter(k => !k.isSigner).map(k => k.pubkey),
        ...tok.ix.keys.filter(k => !k.isSigner && k.isWritable).map(k => k.pubkey),
      ];
      const dedup1 = [...new Map(t1Keys.map(k => [k.toBase58(), k])).values()];
      const t1Set = new Set(dedup1.map(k => k.toBase58()));
      const dedup2 = [...new Map(t2Keys.filter(k => !t1Set.has(k.toBase58())).map(k => [k.toBase58(), k])).values()];
      const tables = [
        makeLookupTable(labeledPublicKey(`lut-two-a-${i}`), dedup1),
        ...(dedup2.length > 0 ? [makeLookupTable(labeledPublicKey(`lut-two-b-${i}`), dedup2)] : []),
      ];
      pushCase('bundle-lut2', vault, instructions, tables, context);
      continue;
    } else {
      // Ephemeral signer + CreateAccount + InitializeAccount + Transfer + Memo + 1 lookup table
      const ephemeral = labeledPublicKey(`ephemeral-${i}`);
      const tokInit = buildTokenIx(8, vault, splToken.TOKEN_PROGRAM_ID);
      const sysCreate = new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: vault, isSigner: true, isWritable: true },
          { pubkey: ephemeral, isSigner: true, isWritable: true },
        ],
        data: Buffer.concat([rawU32Le(0), rawU64Le(2_039_280n), rawU64Le(165n), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      });
      const memo = buildMemoIx(i, vault);
      instructions.push(sysCreate, tokInit.ix, buildSystemIx(6, vault), memo);
      const tableKeys = [
        SystemProgram.programId,
        splToken.TOKEN_PROGRAM_ID,
        ...tokInit.ix.keys.filter(k => !k.isSigner).map(k => k.pubkey),
      ];
      const dedup = [...new Map(tableKeys.map(k => [k.toBase58(), k])).values()];
      const table = makeLookupTable(labeledPublicKey(`lut-eph-${i}`), dedup);
      pushCase('bundle-lut1', vault, instructions, [table], tokInit.context);
      continue;
    }

    pushCase('bundle', vault, instructions, [], context);
  }

  const baselineCount: number = cases.length;
  if (baselineCount !== 500) {
    throw new Error(`Expected 500 baseline generated messages, got ${baselineCount}`);
  }

  // ---- 10. FIX-DIV Divergence-Closure Cases (50 messages: DIV-01..DIV-07, 25 Borsh + 25 compact) ----
  const divVault = offCurvePublicKey('fix-div-vault');
  const divAcct0 = labeledPublicKey('fix-div-acct-0');
  const divAcct1 = labeledPublicKey('fix-div-acct-1');
  const divAcct2 = labeledPublicKey('fix-div-acct-2');
  const divAcct3 = labeledPublicKey('fix-div-acct-3');
  const divOwner = labeledPublicKey('fix-div-owner');
  const BPF_UPGRADEABLE_LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const STAKE_PROGRAM = new PublicKey('Stake11111111111111111111111111111111111111');
  const VOTE_PROGRAM = new PublicKey('Vote111111111111111111111111111111111111111');
  const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');

  let divIdx = 0;
  function pushNamedCase(
    id: string,
    category: string,
    instructions: TransactionInstruction[],
    tables: AddressLookupTableAccount[] = [],
    context: SerializedDecodeContext = emptyContext(),
  ): void {
    const encoding: 'borsh' | 'compact' = divIdx++ % 2 === 0 ? 'borsh' : 'compact';
    const messageHex = compileStoredMessage(divVault, instructions, tables, encoding);
    cases.push({
      id,
      category,
      encoding,
      messageHex,
      lookupTables: tables.map(t => ({
        key: t.key.toBase58(),
        addresses: t.state.addresses.map(a => a.toBase58()),
      })),
      context,
    });
    categories[category] = (categories[category] ?? 0) + 1;
  }

  function serializeRawStored(
    stored: squadsSdk.generated.VaultTransactionMessage,
    encoding: 'borsh' | 'compact',
  ): string {
    if (encoding === 'borsh') {
      const [borshBytes] = squadsSdk.generated.vaultTransactionMessageBeet.serialize(stored);
      return Buffer.from(borshBytes).toString('hex');
    }
    const compact: squadsSdk.types.TransactionMessage = {
      numSigners: stored.numSigners,
      numWritableSigners: stored.numWritableSigners,
      numWritableNonSigners: stored.numWritableNonSigners,
      accountKeys: stored.accountKeys,
      instructions: stored.instructions.map(ix => ({
        programIdIndex: ix.programIdIndex,
        accountIndexes: Array.from(ix.accountIndexes),
        data: Array.from(ix.data),
      })),
      addressTableLookups: stored.addressTableLookups.map(l => ({
        accountKey: l.accountKey,
        writableIndexes: Array.from(l.writableIndexes),
        readonlyIndexes: Array.from(l.readonlyIndexes),
      })),
    };
    const [compactBytes] = squadsSdk.types.transactionMessageBeet.serialize(compact);
    return Buffer.from(compactBytes).toString('hex');
  }

  function pushRejectedCase(
    id: string,
    category: string,
    stored: squadsSdk.generated.VaultTransactionMessage,
    tables: AddressLookupTableAccount[] = [],
  ): void {
    const encoding: 'borsh' | 'compact' = divIdx++ % 2 === 0 ? 'borsh' : 'compact';
    cases.push({
      id,
      category,
      encoding,
      messageHex: serializeRawStored(stored, encoding),
      lookupTables: tables.map(t => ({
        key: t.key.toBase58(),
        addresses: t.state.addresses.map(a => a.toBase58()),
      })),
      context: emptyContext(),
      expectDecompileError: true,
    });
    categories[category] = (categories[category] ?? 0) + 1;
  }

  const rawBytesSeed = (bytes: Buffer): Buffer => Buffer.concat([rawU64Le(BigInt(bytes.length)), bytes]);

  // DIV-01 (6): System and ComputeBudget trailing bytes -> unknown + UNKNOWN_PROGRAM
  {
    const sysTransfer = SystemProgram.transfer({ fromPubkey: divVault, toPubkey: divAcct0, lamports: 1_000n });
    pushNamedCase('div-01-system-transfer-trailing', 'div-01', [
      new TransactionInstruction({ programId: sysTransfer.programId, keys: sysTransfer.keys, data: Buffer.concat([sysTransfer.data, Buffer.from([0xaa])]) }),
    ]);
    const sysAssign = SystemProgram.assign({ accountPubkey: divVault, programId: splToken.TOKEN_PROGRAM_ID });
    pushNamedCase('div-01-system-assign-trailing', 'div-01', [
      new TransactionInstruction({ programId: sysAssign.programId, keys: sysAssign.keys, data: Buffer.concat([sysAssign.data, Buffer.from([0x00])]) }),
    ]);
    const sysCreate = SystemProgram.createAccount({ fromPubkey: divVault, newAccountPubkey: divAcct0, lamports: 2_039_280, space: 165, programId: splToken.TOKEN_PROGRAM_ID });
    pushNamedCase('div-01-system-create-trailing', 'div-01', [
      new TransactionInstruction({ programId: sysCreate.programId, keys: sysCreate.keys, data: Buffer.concat([sysCreate.data, Buffer.from([0x01])]) }),
    ]);
    const cbLimit = ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 });
    pushNamedCase('div-01-compute-limit-trailing', 'div-01', [
      new TransactionInstruction({ programId: cbLimit.programId, keys: [], data: Buffer.concat([cbLimit.data, Buffer.from([0xbb])]) }),
    ]);
    const cbPrice = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 15_000n });
    pushNamedCase('div-01-compute-price-trailing', 'div-01', [
      new TransactionInstruction({ programId: cbPrice.programId, keys: [], data: Buffer.concat([cbPrice.data, Buffer.from([0x00])]) }),
    ]);
    const cbHeap = ComputeBudgetProgram.requestHeapFrame({ bytes: 65_536 });
    pushNamedCase('div-01-compute-heap-trailing', 'div-01', [
      new TransactionInstruction({ programId: cbHeap.programId, keys: [], data: Buffer.concat([cbHeap.data, Buffer.from([0xff])]) }),
    ]);
  }

  // DIV-02 (4): SPL Token / Token-2022 SetAuthority authorityType > 3 -> unknown + UNKNOWN_PROGRAM
  {
    const patchAuthType = (ix: TransactionInstruction, type: number) => {
      const data = Buffer.from(ix.data);
      data[1] = type;
      return new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data });
    };
    pushNamedCase('div-02-token-set-auth-type-4', 'div-02', [
      patchAuthType(splToken.createSetAuthorityInstruction(divAcct0, divVault, 2, divAcct1, [], splToken.TOKEN_PROGRAM_ID), 4),
    ]);
    pushNamedCase('div-02-token-set-auth-type-255', 'div-02', [
      patchAuthType(splToken.createSetAuthorityInstruction(divAcct0, divVault, 2, divAcct1, [], splToken.TOKEN_PROGRAM_ID), 255),
    ]);
    pushNamedCase('div-02-token2022-set-auth-perm-delegate', 'div-02', [
      patchAuthType(splToken.createSetAuthorityInstruction(divAcct0, divVault, 2, divAcct1, [], splToken.TOKEN_2022_PROGRAM_ID), 8),
    ]);
    pushNamedCase('div-02-token2022-set-auth-type-255-none', 'div-02', [
      patchAuthType(splToken.createSetAuthorityInstruction(divAcct0, divVault, 2, null, [], splToken.TOKEN_2022_PROGRAM_ID), 255),
    ]);
  }

  // DIV-03 (2): Jupiter Perps substituted long collateral mint -> unknown + UNKNOWN_PROGRAM (regression lock)
  {
    const subMint = (baseIx: TransactionInstruction, fakeMint: PublicKey) => {
      const requestPda = baseIx.keys[5]!.pubkey;
      const keys = baseIx.keys.map((k, i) => {
        if (i === 1) return { ...k, pubkey: splToken.getAssociatedTokenAddressSync(fakeMint, divVault, true, splToken.TOKEN_PROGRAM_ID, splToken.ASSOCIATED_TOKEN_PROGRAM_ID) };
        if (i === 6) return { ...k, pubkey: splToken.getAssociatedTokenAddressSync(fakeMint, requestPda, true, splToken.TOKEN_PROGRAM_ID, splToken.ASSOCIATED_TOKEN_PROGRAM_ID) };
        if (i === 9) return { ...k, pubkey: fakeMint };
        return k;
      });
      return new TransactionInstruction({ programId: baseIx.programId, keys, data: baseIx.data });
    };
    pushNamedCase('div-03-jupiter-long-usdc-mint', 'div-03', [
      subMint(buildJupiterOpenIx({
        owner: divVault, market: 'SOL', side: 'long',
        sizeUsdDelta: 10_000_000n, collateralTokenDelta: 1_000_000_000n, priceSlippage: 130_000_000n, counter: 7n,
      }), USDC_MINT),
    ]);
    pushNamedCase('div-03-jupiter-long-wrong-custody-mint', 'div-03', [
      subMint(buildJupiterCloseIx({
        owner: divVault, market: 'BTC', side: 'long',
        collateralUsdDelta: 0n, sizeUsdDelta: 0n, priceSlippage: 90_000_000_000n, entirePosition: true, counter: 8n,
      }), WSOL_MINT),
    ]);
  }

  // DIV-04 (8): System seeded instructions seed length/UTF-8 and AllocateWithSeed/AssignWithSeed account count
  {
    const seed33 = Buffer.alloc(33, 0x61);
    const badUtf8A = Buffer.from([0xff, 0xfe]);
    const badUtf8B = Buffer.from([0xc3, 0x28]);
    pushNamedCase('div-04-create-seed-33-bytes', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divVault, isSigner: true, isWritable: true },
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(3), divAcct1.toBuffer(), rawBytesSeed(seed33), rawU64Le(2_039_280n), rawU64Le(165n), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-transfer-seed-invalid-utf8', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([rawU32Le(11), rawU64Le(500n), rawBytesSeed(badUtf8A), SystemProgram.programId.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-allocate-seed-33-bytes', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(9), divVault.toBuffer(), rawBytesSeed(seed33), rawU64Le(128n), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-assign-seed-invalid-utf8', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(10), divVault.toBuffer(), rawBytesSeed(badUtf8B), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-allocate-seed-missing-base-key', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{ pubkey: divAcct0, isSigner: false, isWritable: true }],
        data: Buffer.concat([rawU32Le(9), divVault.toBuffer(), rawBincodeString('ok'), rawU64Le(128n), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-assign-seed-missing-base-key', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{ pubkey: divAcct0, isSigner: false, isWritable: true }],
        data: Buffer.concat([rawU32Le(10), divVault.toBuffer(), rawBincodeString('ok'), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-transfer-seed-empty-valid', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([rawU32Le(11), rawU64Le(1_000_000_000n), rawBincodeString(''), SystemProgram.programId.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-04-create-seed-bom-valid', 'div-04', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [
          { pubkey: divVault, isSigner: true, isWritable: true },
          { pubkey: divAcct0, isSigner: false, isWritable: true },
        ],
        data: Buffer.concat([rawU32Le(3), divVault.toBuffer(), rawBincodeString('\uFEFFabc'), rawU64Le(2_039_280n), rawU64Le(165n), splToken.TOKEN_PROGRAM_ID.toBuffer()]),
      }),
    ]);
  }

  // DIV-05 (4): Duplicate static accountKeys and duplicate stored addressTableLookups -> BOTH reject decompile
  {
    const lut = makeLookupTable(labeledPublicKey('fix-div-lut'), [divAcct1, divAcct2]);
    pushRejectedCase('div-05-dup-static-keys-borsh', 'div-05', {
      numSigners: 1,
      numWritableSigners: 1,
      numWritableNonSigners: 0,
      accountKeys: [divVault, divVault],
      instructions: [],
      addressTableLookups: [],
    });
    pushRejectedCase('div-05-dup-static-keys-compact', 'div-05', {
      numSigners: 1,
      numWritableSigners: 1,
      numWritableNonSigners: 1,
      accountKeys: [divVault, divAcct0, divAcct0],
      instructions: [],
      addressTableLookups: [],
    });
    pushRejectedCase('div-05-dup-stored-lut-borsh', 'div-05', {
      numSigners: 1,
      numWritableSigners: 1,
      numWritableNonSigners: 0,
      accountKeys: [divVault],
      instructions: [],
      addressTableLookups: [
        { accountKey: lut.key, writableIndexes: Uint8Array.from([0]), readonlyIndexes: Uint8Array.from([]) },
        { accountKey: lut.key, writableIndexes: Uint8Array.from([]), readonlyIndexes: Uint8Array.from([1]) },
      ],
    }, [lut]);
    pushRejectedCase('div-05-dup-stored-lut-compact', 'div-05', {
      numSigners: 1,
      numWritableSigners: 1,
      numWritableNonSigners: 0,
      accountKeys: [divVault],
      instructions: [],
      addressTableLookups: [
        { accountKey: lut.key, writableIndexes: Uint8Array.from([0]), readonlyIndexes: Uint8Array.from([]) },
        { accountKey: lut.key, writableIndexes: Uint8Array.from([]), readonlyIndexes: Uint8Array.from([1]) },
      ],
    }, [lut]);
  }

  // DIV-06 (8): System Nonce instructions (tags 4, 5, 6, 7, 12) + malformed/trailing + bundle
  {
    const advance = SystemProgram.nonceAdvance({ noncePubkey: divAcct0, authorizedPubkey: divVault });
    pushNamedCase('div-06-nonce-advance', 'div-06', [advance]);
    pushNamedCase('div-06-nonce-withdraw', 'div-06', [
      SystemProgram.nonceWithdraw({ noncePubkey: divAcct0, authorizedPubkey: divVault, toPubkey: divAcct1, lamports: 1_500_000 }),
    ]);
    pushNamedCase('div-06-nonce-initialize', 'div-06', [
      SystemProgram.nonceInitialize({ noncePubkey: divAcct0, authorizedPubkey: divVault }),
    ]);
    pushNamedCase('div-06-nonce-authorize', 'div-06', [
      SystemProgram.nonceAuthorize({ noncePubkey: divAcct0, authorizedPubkey: divVault, newAuthorizedPubkey: divAcct1 }),
    ]);
    pushNamedCase('div-06-nonce-upgrade', 'div-06', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{ pubkey: divAcct0, isSigner: false, isWritable: true }],
        data: rawU32Le(12),
      }),
    ]);
    pushNamedCase('div-06-nonce-advance-trailing', 'div-06', [
      new TransactionInstruction({ programId: advance.programId, keys: advance.keys, data: Buffer.concat([advance.data, Buffer.from([0x00])]) }),
    ]);
    pushNamedCase('div-06-nonce-withdraw-truncated', 'div-06', [
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{ pubkey: divAcct0, isSigner: false, isWritable: true }],
        data: Buffer.concat([rawU32Le(5), Buffer.from([1, 2, 3])]),
      }),
    ]);
    pushNamedCase('div-06-nonce-bundle-with-transfer', 'div-06', [
      advance,
      SystemProgram.transfer({ fromPubkey: divVault, toPubkey: divAcct1, lamports: 42_000n }),
    ]);
  }

  // DIV-07 (18): BPF Upgradeable Loader (5), Stake (6), Vote (7) authority warnings and malformed cases
  {
    // Loader (5)
    pushNamedCase('div-07-loader-set-authority', 'div-07-loader', [
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
        ],
        data: rawU32Le(4),
      }),
    ]);
    pushNamedCase('div-07-loader-set-authority-none', 'div-07-loader', [
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: rawU32Le(4),
      }),
    ]);
    pushNamedCase('div-07-loader-set-authority-checked', 'div-07-loader', [
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: true, isWritable: false },
        ],
        data: rawU32Le(7),
      }),
    ]);
    pushNamedCase('div-07-loader-close-program', 'div-07-loader', [
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct2, isSigner: false, isWritable: true },
        ],
        data: rawU32Le(5),
      }),
    ]);
    pushNamedCase('div-07-loader-close-buffer-and-trailing', 'div-07-loader', [
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: rawU32Le(5),
      }),
      new TransactionInstruction({
        programId: BPF_UPGRADEABLE_LOADER,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(4), Buffer.from([0x00])]),
      }),
    ]);

    // Stake (6)
    pushNamedCase('div-07-stake-authorize-staker', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(0)]),
      }),
    ]);
    pushNamedCase('div-07-stake-authorize-withdrawer', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(1)]),
      }),
    ]);
    pushNamedCase('div-07-stake-authorize-with-seed', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(8), divAcct2.toBuffer(), rawU32Le(1), rawBincodeString('stake-seed'), divOwner.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-07-stake-authorize-checked', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct2, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(10), rawU32Le(0)]),
      }),
    ]);
    pushNamedCase('div-07-stake-authorize-checked-with-seed', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divAcct2, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(11), rawU32Le(1), rawBincodeString('checked-seed'), divOwner.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-07-stake-delegate-and-malformed', 'div-07-stake', [
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: rawU32Le(2),
      }),
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(8), divAcct2.toBuffer(), rawU32Le(1), rawBytesSeed(Buffer.alloc(33, 0x73)), divOwner.toBuffer()]),
      }),
      new TransactionInstruction({
        programId: STAKE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(1), Buffer.from([0x00])]),
      }),
    ]);

    // Vote (7)
    pushNamedCase('div-07-vote-authorize-withdrawer', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(1)]),
      }),
    ]);
    pushNamedCase('div-07-vote-authorize-voter-and-bls', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(0)]),
      }),
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(2), Buffer.alloc(48 + 96, 0x11)]),
      }),
    ]);
    pushNamedCase('div-07-vote-authorize-checked-withdrawer', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct2, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(7), rawU32Le(1)]),
      }),
    ]);
    pushNamedCase('div-07-vote-authorize-with-seed-withdrawer', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(10), rawU32Le(1), divOwner.toBuffer(), rawBincodeString('vote-seed'), divAcct2.toBuffer()]),
      }),
    ]);
    pushNamedCase('div-07-vote-authorize-checked-with-seed', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
          { pubkey: divAcct2, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(11), rawU32Le(1), divOwner.toBuffer(), rawBincodeString('vote-chk')]),
      }),
    ]);
    pushNamedCase('div-07-vote-commission-collector-redirect', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct3, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(17), rawU32Le(0)]),
      }),
    ]);
    pushNamedCase('div-07-vote-commission-collector-self-and-trailing', 'div-07-vote', [
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct0, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(17), rawU32Le(1)]),
      }),
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(1), divAcct2.toBuffer(), rawU32Le(1), Buffer.from([0x00])]),
      }),
      new TransactionInstruction({
        programId: VOTE_PROGRAM,
        keys: [
          { pubkey: divAcct0, isSigner: false, isWritable: true },
          { pubkey: divAcct1, isSigner: false, isWritable: false },
          { pubkey: divVault, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([rawU32Le(10), rawU32Le(1), divOwner.toBuffer(), rawBytesSeed(Buffer.alloc(33, 0x76)), divAcct2.toBuffer()]),
      }),
    ]);
  }

  const totalCount: number = cases.length;
  if (totalCount !== 550) {
    throw new Error(`Expected 550 generated messages, got ${totalCount}`);
  }

  return {
    format: 'opensquadron-diff-corpus-v1',
    seed: CORPUS_SEED,
    count: cases.length,
    categories,
    cases,
  };
}
