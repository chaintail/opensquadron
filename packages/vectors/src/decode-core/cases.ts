import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { MEMO_PROGRAM_ID } from '@solana/spl-memo';
import type { AssetRef, DecodedAction } from '@opensquadron/contracts';
import type { Definition, Metadata, Parameters } from './builders.ts';

/** Public addresses from label hashes: no keypairs or private keys exist here. */
export const address = (label: string): string => new PublicKey(createHash('sha256').update(`opensquadron:decode-core:${label}`).digest()).toBase58();
const from = address('source'), to = address('destination'), owner = address('owner');
const mint = address('mint'), delegate = address('delegate'), payer = address('payer');
const multisig = address('multisig'), signerA = address('signer-a'), signerB = address('signer-b');
const empty = (): Metadata => ({ assets: {}, tokenAccounts: {} });
const sol: AssetRef = { mint: 'SOL', symbol: 'SOL', decimals: 9 };
const transfer = (asset: AssetRef, amount: string): Extract<DecodedAction, { kind: 'transfer' }> => ({ kind: 'transfer', asset, from, to, amount });

/** Expectations below are authored from stated parameters, never decoded bytes. */
export async function definitions(): Promise<Record<string, Definition[]>> {
  const files: Record<string, Definition[]> = {};
  const add = (file: string, name: string, builder: string, params: Parameters, expected: DecodedAction, context = empty()): void => {
    (files[file] ??= []).push({ name, builder, params, context, expected: [expected] });
  };
  for (const [name, lamports, amount] of [
    ['zero', '0', '0'], ['one_lamport', '1', '0.000000001'],
    ['fraction', '1234567890', '1.23456789'],
    ['above_safe_integer', '9007199254740993', '9007199.254740993'],
    ['u64_max', '18446744073709551615', '18446744073.709551615'],
  ] as const) add('system', `transfer_${name}`, 'SystemProgram.transfer', { fromPubkey: from, toPubkey: to, lamports }, transfer(sol, amount));

  const seed = 'treasury';
  const derived = (await PublicKey.createWithSeed(new PublicKey(owner), seed, TOKEN_PROGRAM_ID)).toBase58();
  add('system', 'transfer_with_seed', 'SystemProgram.transferWithSeed', {
    fromPubkey: derived, toPubkey: to, basePubkey: owner, seed, programId: TOKEN_PROGRAM_ID.toBase58(), lamports: '1000000001',
  }, { ...transfer(sol, '1.000000001'), from: derived });
  for (const seeded of [false, true]) {
    const account = seeded ? derived : from;
    const base: Parameters = seeded ? { basePubkey: owner, seed } : {};
    add('system', `create_account${seeded ? '_with_seed' : ''}`, seeded ? 'SystemProgram.createAccountWithSeed' : 'SystemProgram.createAccount', {
      fromPubkey: payer, newAccountPubkey: account, lamports: '2039280', space: 165, programId: TOKEN_PROGRAM_ID.toBase58(), ...base,
    }, { kind: 'account.create', detail: `Create account ${account}, 0.00203928 SOL rent, owner ${TOKEN_PROGRAM_ID.toBase58()}` });
    add('system', `assign${seeded ? '_with_seed' : ''}`, seeded ? 'SystemProgram.assignWithSeed' : 'SystemProgram.assign', {
      accountPubkey: account, programId: TOKEN_PROGRAM_ID.toBase58(), ...base,
    }, { kind: 'system.takeover', op: 'assign', account, to: TOKEN_PROGRAM_ID.toBase58() });
    const allocate: Parameters = { accountPubkey: account, space: 165, ...base };
    if (seeded) allocate.programId = TOKEN_PROGRAM_ID.toBase58();
    add('system', `allocate${seeded ? '_with_seed' : ''}`, seeded ? 'SystemProgram.allocateWithSeed' : 'SystemProgram.allocate', allocate,
      { kind: 'system.takeover', op: 'allocate', account, ...(seeded ? { to: TOKEN_PROGRAM_ID.toBase58() } : {}) });
  }

  for (const [family, program] of [['token', TOKEN_PROGRAM_ID], ['token-2022', TOKEN_2022_PROGRAM_ID]] as const) {
    const programId = program.toBase58();
    const asset: AssetRef = { mint, symbol: 'USD', decimals: 6 };
    const context: Metadata = { assets: { [mint]: asset }, tokenAccounts: { [from]: asset, [to]: asset } };
    for (const [name, amount, expected] of [
      ['zero', '0', '0'], ['one_unit', '1', '0.000001'], ['fraction', '12345678', '12.345678'],
      ['above_safe_integer', '9007199254740993', '9007199254.740993'],
      ['u64_max', '18446744073709551615', '18446744073709.551615'],
    ] as const) {
      for (const checked of [false, true]) add(family, `transfer${checked ? '_checked' : ''}_${name}`, checked ? 'createTransferCheckedInstruction' : 'createTransferInstruction', {
        source: from, destination: to, owner, amount, programId, ...(checked ? { mint, decimals: 6 } : {}),
      }, transfer(asset, expected), context);
    }
    for (const [decimals, amount, expected] of [[0, '18446744073709551615', '18446744073709551615'], [9, '1000000001', '1.000000001'], [18, '1', '0.000000000000000001']] as const) {
      add(family, `transfer_checked_decimals_${decimals}`, 'createTransferCheckedInstruction', {
        source: from, mint, destination: to, owner, amount, decimals, programId,
      }, transfer({ mint, decimals }, expected));
    }
    add(family, 'transfer_checked_multisig', 'createTransferCheckedInstruction', {
      source: from, mint, destination: to, owner: multisig, amount: '1000000', decimals: 6, multiSigners: [signerA, signerB], programId,
    }, transfer(asset, '1'), context);
    add(family, 'transfer_multisig', 'createTransferInstruction', {
      source: from, destination: to, owner: multisig, amount: '1000000', multiSigners: [signerA, signerB], programId,
    }, transfer(asset, '1'), context);
    for (const checked of [false, true]) add(family, `approve${checked ? '_checked' : ''}`, checked ? 'createApproveCheckedInstruction' : 'createApproveInstruction', {
      account: from, delegate, owner, amount: '18446744073709551615', programId, ...(checked ? { mint, decimals: 6 } : {}),
    }, { kind: 'token.authority', op: 'approve', account: from, to: delegate }, context);
    for (const [name, authorityType, account, newAuthority] of [
      ['account_owner', 2, from, delegate], ['close_authority', 3, from, delegate],
      ['mint_authority', 0, mint, delegate], ['remove_mint_authority', 0, mint, null],
      ['remove_freeze_authority', 1, mint, null],
    ] as const) add(family, `set_${name}`, 'createSetAuthorityInstruction', { account, currentAuthority: owner, authorityType, newAuthority, programId },
      { kind: 'token.authority', op: 'setAuthority', account, ...(newAuthority ? { to: newAuthority } : {}) });
    add(family, 'approve_multisig', 'createApproveInstruction', {
      account: from, delegate, owner: multisig, amount: '1000000', multiSigners: [signerA, signerB], programId,
    }, { kind: 'token.authority', op: 'approve', account: from, to: delegate });
    add(family, 'set_authority_multisig', 'createSetAuthorityInstruction', {
      account: from, currentAuthority: multisig, authorityType: 3, newAuthority: delegate, multiSigners: [signerA, signerB], programId,
    }, { kind: 'token.authority', op: 'setAuthority', account: from, to: delegate });
    add(family, 'close_account', 'createCloseAccountInstruction', { account: from, destination: to, owner, programId },
      { kind: 'token.authority', op: 'closeAccount', account: from, to });
    add(family, 'close_account_multisig', 'createCloseAccountInstruction', {
      account: from, destination: to, owner: multisig, multiSigners: [signerA, signerB], programId,
    }, { kind: 'token.authority', op: 'closeAccount', account: from, to });
    for (const suffix of ['', '2', '3']) add(family, `initialize_account${suffix}`, `createInitializeAccount${suffix}Instruction`, { account: from, mint, owner, programId },
      { kind: 'token.account.create', detail: `Initialize token account ${from} for mint ${mint}` });
  }

  // Off-curve vault ownership is essential for the Squads signing path.
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from('decode-core-vault')], SystemProgram.programId);
  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    for (const idempotent of [false, true]) {
      for (const metadata of [false, true]) {
        const associatedToken = getAssociatedTokenAddressSync(new PublicKey(mint), vault, true, program).toBase58();
        add('ata', `${program.equals(TOKEN_PROGRAM_ID) ? 'token' : 'token_2022'}_${idempotent ? 'idempotent' : 'create'}_${metadata ? 'symbol' : 'mint'}`,
          idempotent ? 'createAssociatedTokenAccountIdempotentInstruction' : 'createAssociatedTokenAccountInstruction',
          { payer, associatedToken, owner: vault.toBase58(), mint, tokenProgramId: program.toBase58() },
          { kind: 'token.account.create', detail: `Associated token account for ${metadata ? 'USD' : mint} owned by ${vault.toBase58()}` },
          metadata ? { assets: { [mint]: { mint, symbol: 'USD', decimals: 6 } }, tokenAccounts: {} } : empty());
      }
    }
  }
  for (const units of [200000, 1400000]) add('compute-budget', `unit_limit_${units}`, 'ComputeBudgetProgram.setComputeUnitLimit', { units }, { kind: 'compute.budget', detail: `Compute unit limit ${units}` });
  for (const bytes of [32768, 262144]) add('compute-budget', `heap_frame_${bytes}`, 'ComputeBudgetProgram.requestHeapFrame', { bytes }, { kind: 'compute.budget', detail: `Heap frame ${bytes}` });
  for (const microLamports of ['0', '25000', '9007199254740993', '18446744073709551615']) add('compute-budget', `unit_price_${microLamports}`, 'ComputeBudgetProgram.setComputeUnitPrice', { microLamports }, { kind: 'compute.budget', detail: `Compute unit price ${microLamports}` });

  for (const [version, programId] of [
    ['current', MEMO_PROGRAM_ID.toBase58()],
    ['v2', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'],
    ['v1', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'],
  ] as const) {
    for (const [name, memo, multiSigners] of [
      ['empty', '', []], ['treasury', 'Treasury payment 42', [signerA]],
      ['unicode', 'Treasury • café • 東京 🚀\nInvoice 42', [signerA, signerB]],
    ] as const) add('memo', `${version}_${name}`, 'createMemoInstruction', { memo, multiSigners: [...multiSigners], ...(version === 'current' ? {} : { programId }) }, { kind: 'memo', detail: memo });
  }
  return files;
}
