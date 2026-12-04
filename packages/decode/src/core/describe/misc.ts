/** Adapted from Squads public-v4-client @ 02bbd7d4, MIT. See ../LICENSE.public-v4-client. */
import type { Ix } from "@opensquadron/contracts";
import { decodeBase64 } from "../bytes.ts";
import { ByteReader } from './reader.ts';
import { accountAt, address, nameAccounts, text } from './fields.ts';
import type { DecodedCall, DescribedField, ProgramDecoder } from './types.ts';

export const BPF_UPGRADEABLE_LOADER_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const MEMO_PROGRAM_IDS = [
  'Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
] as const;

const callOf =
  (program: string) =>
  (
    ix: Ix,
    name: string,
    roles: readonly string[],
    fields: readonly DescribedField[] = [],
    extra: Partial<DecodedCall> = {}
  ): DecodedCall => ({ program, name, fields, accounts: nameAccounts(ix, roles), ...extra });

const loaderCall = callOf('BPF Upgradeable Loader');

/**
 * Account 0 is a ProgramData account (upgrade authority) or a buffer (buffer authority).
 * The bytes do not tell which. `describeInstruction` uses `ctx.loaderAccountKinds` for that.
 */
function upgradeAuthorityChange(ix: Ix, newAuthority: string | null) {
  const account = accountAt(ix, 0);
  return account ? [{ role: 'program-upgrade-authority' as const, account, newAuthority }] : [];
}

const loaderDecoders: Record<number, (ix: Ix, r: ByteReader) => DecodedCall> = {
  0: (ix) => loaderCall(ix, 'Initialize Buffer', ['Buffer account', 'Buffer authority']),
  1: (ix, r) => {
    const offset = r.u32();
    const length = r.u64();
    if (length > BigInt(r.remaining)) throw new Error('Write payload exceeds remaining bytes');
    r.bytes(Number(length));
    return loaderCall(
      ix,
      'Write',
      ['Buffer account', 'Buffer authority'],
      [text('Offset', String(offset))]
    );
  },
  2: (ix, r) =>
    loaderCall(
      ix,
      'Deploy With Max Data Length',
      [
        'Payer',
        'Program data account',
        'Program account',
        'Buffer account',
        'Rent sysvar',
        'Clock sysvar',
        'System program',
        'Upgrade authority',
      ],
      [text('Max data length', `${r.u64()} bytes`)]
    ),
  3: (ix) => {
    const [program, buffer] = [accountAt(ix, 1), accountAt(ix, 2)];
    return loaderCall(
      ix,
      'Upgrade',
      [
        'Program data account',
        'Program account',
        'Buffer account',
        'Spill account',
        'Rent sysvar',
        'Clock sysvar',
        'Upgrade authority',
      ],
      [
        ...(program ? [address('Program', program)] : []),
        ...(buffer ? [address('Buffer', buffer)] : []),
      ]
    );
  },
  4: (ix) => {
    const newAuthority = accountAt(ix, 2);
    return loaderCall(
      ix,
      'Set Authority',
      ['Program data or buffer account', 'Current authority', 'New authority'],
      [newAuthority ? address('New authority', newAuthority) : text('New authority', 'None')],
      { authorityChanges: upgradeAuthorityChange(ix, newAuthority) }
    );
  },
  5: (ix) => {
    // The program account is present only when the closed account is a ProgramData account.
    const program = accountAt(ix, 3);
    return loaderCall(
      ix,
      'Close',
      ['Account to close', 'Recipient', 'Authority', 'Program account'],
      program ? [address('Program closed', program)] : [],
      program
        ? {
            notes: [
              {
                severity: 'danger',
                message: `Closes program ${program}. It stops working, and no program can be deployed at this address again.`,
              },
            ],
          }
        : {}
    );
  },
  6: (ix, r) =>
    loaderCall(
      ix,
      'Extend Program',
      ['Program data account', 'Program account', 'System program', 'Payer'],
      [text('Additional bytes', String(r.u32()))]
    ),
  7: (ix) => {
    const newAuthority = accountAt(ix, 2);
    return loaderCall(
      ix,
      'Set Authority Checked',
      ['Program data or buffer account', 'Current authority', 'New authority'],
      newAuthority ? [address('New authority', newAuthority)] : [],
      { authorityChanges: upgradeAuthorityChange(ix, newAuthority) }
    );
  },
  8: (ix) => loaderCall(ix, 'Migrate', ['Program data account', 'Program account', 'Authority']),
  9: (ix, r) =>
    loaderCall(
      ix,
      'Extend Program Checked',
      ['Program data account', 'Program account', 'Authority', 'System program', 'Payer'],
      [text('Additional bytes', String(r.u32()))]
    ),
};

export const decodeLoaderInstruction: ProgramDecoder = (ix) => {
  try {
    const r = new ByteReader(decodeBase64(ix.dataB64));
    const decode = loaderDecoders[r.u32()];
    if (!decode) return null;
    const decoded = decode(ix, r);
    return r.remaining === 0 ? decoded : null;
  } catch {
    return null;
  }
};

const budgetCall = callOf('Compute Budget Program');

export const decodeComputeBudgetInstruction: ProgramDecoder = (ix) => {
  try {
    const r = new ByteReader(decodeBase64(ix.dataB64));
    let decoded: DecodedCall | null = null;
    switch (r.u8()) {
      case 1:
        decoded = budgetCall(ix, 'Request Heap Frame', [], [text('Bytes', String(r.u32()))]);
        break;
      case 2:
        decoded = budgetCall(ix, 'Set Compute Unit Limit', [], [text('Units', String(r.u32()))]);
        break;
      case 3:
        decoded = budgetCall(
          ix,
          'Set Compute Unit Price',
          [],
          [text('Micro-lamports per unit', r.u64().toString())]
        );
        break;
      case 4:
        decoded = budgetCall(
          ix,
          'Set Loaded Accounts Data Size Limit',
          [],
          [text('Bytes', String(r.u32()))]
        );
        break;
      default:
        return null;
    }
    return r.remaining === 0 ? decoded : null;
  } catch {
    return null;
  }
};

export const decodeMemoInstruction: ProgramDecoder = (ix) => {
  try {
    const memo = new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(ix.dataB64));
    return callOf('Memo Program')(
      ix,
      'Memo',
      ix.keys.map(() => 'Signer'),
      [text('Memo', memo)]
    );
  } catch {
    return null;
  }
};
