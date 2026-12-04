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

  if (cases.length !== 500) {
    throw new Error(`Expected 500 generated messages, got ${cases.length}`);
  }

  return {
    format: 'opensquadron-diff-corpus-v1',
    seed: CORPUS_SEED,
    count: cases.length,
    categories,
    cases,
  };
}
