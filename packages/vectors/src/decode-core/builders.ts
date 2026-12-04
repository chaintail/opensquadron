/** Official instruction clients only. No OpenSquadron decoder is an oracle. */
import { PublicKey, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import * as token from '@solana/spl-token';
import { createMemoInstruction } from '@solana/spl-memo';
import type { Ix, AssetRef, DecodedAction } from '@opensquadron/contracts';

export type Parameter = string | number | null | string[];
export type Parameters = Record<string, Parameter>;
export type Metadata = {
  assets: Record<string, AssetRef>;
  tokenAccounts: Record<string, AssetRef>;
};
export type Definition = {
  name: string;
  builder: string;
  params: Parameters;
  context: Metadata;
  expected: DecodedAction[];
};
export type Vector = {
  name: string;
  input: { builder: string; params: Parameters; context: Metadata; instruction: Ix };
  expected: DecodedAction[];
};

export function serializeInstruction(ix: TransactionInstruction): Ix {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })),
    dataB64: ix.data.toString('base64'),
  };
}

/** Replay the JSON parameters without converting monetary fields to numbers. */
export function buildInstruction(builder: string, p: Parameters): TransactionInstruction {
  const str = (name: string): string => {
    const value = p[name];
    if (typeof value !== 'string') throw new Error(`Expected string parameter ${name}`);
    return value;
  };
  const num = (name: string): number => {
    const value = p[name];
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`Expected integer parameter ${name}`);
    return value;
  };
  const key = (name: string): PublicKey => new PublicKey(str(name));
  const raw = (name: string): bigint => BigInt(str(name));
  const signers = (): PublicKey[] => {
    const value = p.multiSigners ?? [];
    if (!Array.isArray(value)) throw new Error('Expected multisigner array');
    return value.map(s => new PublicKey(s));
  };
  switch (builder) {
    case 'SystemProgram.transfer': return SystemProgram.transfer({ fromPubkey: key('fromPubkey'), toPubkey: key('toPubkey'), lamports: raw('lamports') });
    case 'SystemProgram.transferWithSeed': return SystemProgram.transfer({ fromPubkey: key('fromPubkey'), toPubkey: key('toPubkey'), basePubkey: key('basePubkey'), seed: str('seed'), programId: key('programId'), lamports: raw('lamports') });
    case 'SystemProgram.createAccount':
    case 'SystemProgram.createAccountWithSeed': {
      // The legacy client takes number here; admit only lossless values at this boundary.
      const lamports = raw('lamports');
      if (lamports > BigInt(Number.MAX_SAFE_INTEGER) || lamports < 0n) throw new Error('Unsafe create-account rent');
      const common = { fromPubkey: key('fromPubkey'), newAccountPubkey: key('newAccountPubkey'), lamports: Number(lamports), space: num('space'), programId: key('programId') };
      return builder.endsWith('WithSeed')
        ? SystemProgram.createAccountWithSeed({ ...common, basePubkey: key('basePubkey'), seed: str('seed') })
        : SystemProgram.createAccount(common);
    }
    case 'SystemProgram.assign': return SystemProgram.assign({ accountPubkey: key('accountPubkey'), programId: key('programId') });
    case 'SystemProgram.assignWithSeed': return SystemProgram.assign({ accountPubkey: key('accountPubkey'), basePubkey: key('basePubkey'), seed: str('seed'), programId: key('programId') });
    case 'SystemProgram.allocate': return SystemProgram.allocate({ accountPubkey: key('accountPubkey'), space: num('space') });
    case 'SystemProgram.allocateWithSeed': return SystemProgram.allocate({ accountPubkey: key('accountPubkey'), basePubkey: key('basePubkey'), seed: str('seed'), space: num('space'), programId: key('programId') });
    case 'createTransferInstruction': return token.createTransferInstruction(key('source'), key('destination'), key('owner'), raw('amount'), signers(), key('programId'));
    case 'createTransferCheckedInstruction': return token.createTransferCheckedInstruction(key('source'), key('mint'), key('destination'), key('owner'), raw('amount'), num('decimals'), signers(), key('programId'));
    case 'createApproveInstruction': return token.createApproveInstruction(key('account'), key('delegate'), key('owner'), raw('amount'), signers(), key('programId'));
    case 'createApproveCheckedInstruction': return token.createApproveCheckedInstruction(key('account'), key('mint'), key('delegate'), key('owner'), raw('amount'), num('decimals'), signers(), key('programId'));
    case 'createSetAuthorityInstruction': return token.createSetAuthorityInstruction(key('account'), key('currentAuthority'), num('authorityType'), p.newAuthority === null ? null : key('newAuthority'), signers(), key('programId'));
    case 'createCloseAccountInstruction': return token.createCloseAccountInstruction(key('account'), key('destination'), key('owner'), signers(), key('programId'));
    case 'createInitializeAccountInstruction': return token.createInitializeAccountInstruction(key('account'), key('mint'), key('owner'), key('programId'));
    case 'createInitializeAccount2Instruction': return token.createInitializeAccount2Instruction(key('account'), key('mint'), key('owner'), key('programId'));
    case 'createInitializeAccount3Instruction': return token.createInitializeAccount3Instruction(key('account'), key('mint'), key('owner'), key('programId'));
    case 'createAssociatedTokenAccountInstruction': return token.createAssociatedTokenAccountInstruction(key('payer'), key('associatedToken'), key('owner'), key('mint'), key('tokenProgramId'), token.ASSOCIATED_TOKEN_PROGRAM_ID);
    case 'createAssociatedTokenAccountIdempotentInstruction': return token.createAssociatedTokenAccountIdempotentInstruction(key('payer'), key('associatedToken'), key('owner'), key('mint'), key('tokenProgramId'), token.ASSOCIATED_TOKEN_PROGRAM_ID);
    case 'ComputeBudgetProgram.requestHeapFrame': return ComputeBudgetProgram.requestHeapFrame({ bytes: num('bytes') });
    case 'ComputeBudgetProgram.setComputeUnitLimit': return ComputeBudgetProgram.setComputeUnitLimit({ units: num('units') });
    case 'ComputeBudgetProgram.setComputeUnitPrice': return ComputeBudgetProgram.setComputeUnitPrice({ microLamports: raw('microLamports') });
    case 'createMemoInstruction': {
      const ix = createMemoInstruction(str('memo'), signers());
      // Older deployments have the identical UTF-8 instruction interface. Preserve
      // client-generated bytes and metas; the target is explicit in the parameters.
      if (p.programId !== undefined) ix.programId = key('programId');
      return ix;
    }
    default: throw new Error(`Unknown official builder ${builder}`);
  }
}
