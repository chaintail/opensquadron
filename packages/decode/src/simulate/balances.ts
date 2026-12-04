import { Buffer } from './bytes.ts';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackAccount } from '@solana/spl-token';
import type { AccountInfo, Address, AssetRef, DecodedAction, Ix, SimulationCheck } from '@opensquadron/contracts';
import { decodeBase64 } from '../core/bytes.ts';
import { JUPITER_PROGRAM } from './reasons.ts';

export type BalanceTarget = { account: Address; asset: AssetRef };
/** Bind a decoded keeper open to its request's actual funding token account and escrow ATA. */
export type KeeperDeposit = { actionIndex: number; fundingAccount: Address; escrowAccount: Address };
export type Expectations = { targets: BalanceTarget[]; deltas: Map<string, bigint>; covered: boolean; keeper: boolean };
export const balanceKey = (t: BalanceTarget): string => `${t.account}:${t.asset.mint}`;

/** Derive request bindings from the verified inner instruction; supplied bindings must agree with it. */
export function keeperDepositsFor(actions: readonly DecodedAction[], instructions: readonly Ix[], supplied: readonly KeeperDeposit[] = []): KeeperDeposit[] {
  const unused = instructions.filter(ix => {
    const bytes = decodeBase64(ix.dataB64);
    return ix.programId === JUPITER_PROGRAM && bytes.length >= 16 &&
      [184, 85, 199, 24, 105, 171, 156, 56].every((b, i) => bytes[i] === b);
  });
  const bindings: KeeperDeposit[] = [];
  if (new Set(supplied.map(d => d.actionIndex)).size !== supplied.length) throw new Error('Duplicate keeper binding');
  actions.forEach((a, actionIndex) => {
    if (a.kind !== 'perp.open' || a.venue !== 'jupiter' || a.settle !== 'keeper' || !a.collateral) return;
    const provided = supplied.find(d => d.actionIndex === actionIndex);
    const found = unused.findIndex(ix => ix.keys[4]?.pubkey === a.account && ix.keys[9]?.pubkey === a.collateral?.asset.mint &&
      (!provided || (ix.keys[1]?.pubkey === provided.fundingAccount && ix.keys[6]?.pubkey === provided.escrowAccount)));
    if (found < 0) { if (provided) throw new Error('Keeper binding differs from verified instruction'); return; }
    const ix = unused.splice(found, 1)[0]!;
    if (!ix.keys[1] || !ix.keys[6]) throw new Error('Missing Jupiter request accounts');
    bindings.push({ actionIndex, fundingAccount: ix.keys[1].pubkey, escrowAccount: ix.keys[6].pubkey });
  });
  if (supplied.some(d => !bindings.some(b => b.actionIndex === d.actionIndex))) throw new Error('Invalid keeper binding');
  return bindings;
}

/** Decimal placement only, no rounding: unsupported precision fails rather than changing the amount. */
function atoms(amount: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255 || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(amount)) throw new Error('Invalid exact amount');
  const [whole = '', fraction = ''] = amount.split('.');
  if (/[^0]/.test(fraction.slice(decimals))) throw new Error('Amount exceeds asset precision');
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.slice(0, decimals).padEnd(decimals, '0') || '0');
  if (raw > 18446744073709551615n) throw new Error('Amount exceeds u64');
  return raw;
}

export function expectations(actions: readonly DecodedAction[], extra: readonly BalanceTarget[] = [], deposits: readonly KeeperDeposit[] = []): Expectations {
  const targets = new Map<string, BalanceTarget>();
  const deltas = new Map<string, bigint>();
  const add = (target: BalanceTarget, delta?: bigint) => {
    new PublicKey(target.account);
    if (!Number.isInteger(target.asset.decimals) || target.asset.decimals < 0 || target.asset.decimals > 255) throw new Error('Invalid asset precision');
    if (target.asset.mint !== 'SOL') new PublicKey(target.asset.mint);
    if (target.asset.mint === 'SOL' && target.asset.decimals !== 9) throw new Error('SOL requires 9 decimals');
    const key = balanceKey(target), prior = targets.get(key);
    if (prior && prior.asset.decimals !== target.asset.decimals) throw new Error('Conflicting asset precision');
    targets.set(key, target);
    if (delta !== undefined) deltas.set(key, (deltas.get(key) ?? 0n) + delta);
  };
  extra.forEach(t => add(t));
  if (new Set(deposits.map(d => d.actionIndex)).size !== deposits.length) throw new Error('Duplicate keeper binding');
  for (const d of deposits) {
    const a = actions[d.actionIndex];
    if (a?.kind !== 'perp.open' || a.venue !== 'jupiter' || a.settle !== 'keeper' || !a.collateral || a.collateral.asset.mint === 'SOL' || d.fundingAccount === d.escrowAccount) throw new Error('Invalid keeper deposit binding');
  }
  let covered = actions.length > 0, keeper = false;
  actions.forEach((action, index) => {
    if (action.kind === 'transfer') {
      const raw = atoms(action.amount, action.asset.decimals);
      add({ account: action.from, asset: action.asset }, -raw);
      add({ account: action.to, asset: action.asset }, raw);
    } else if (action.kind === 'perp.open' && action.venue === 'jupiter' && action.settle === 'keeper') {
      keeper = true;
      const binding = deposits.find(d => d.actionIndex === index);
      if (!binding || !action.collateral) { covered = false; return; }
      const raw = atoms(action.collateral.amount, action.collateral.asset.decimals);
      add({ account: binding.fundingAccount, asset: action.collateral.asset }, -raw);
      add({ account: binding.escrowAccount, asset: action.collateral.asset }, raw);
    } else if (!['memo', 'compute.budget'].includes(action.kind)) covered = false;
  });
  return { targets: [...targets.values()], deltas, covered, keeper };
}

export function balance(info: AccountInfo | null, target: BalanceTarget): bigint {
  if (!info) return 0n;
  if (info.address !== target.account) throw new Error('Balance account address differs');
  if (target.asset.mint === 'SOL') {
    if (!/^(0|[1-9][0-9]*)$/.test(info.lamports) || BigInt(info.lamports) > 18446744073709551615n) throw new Error('Invalid lamports');
    return BigInt(info.lamports);
  }
  const owner = new PublicKey(info.owner);
  if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error('Expected token account');
  const account = unpackAccount(new PublicKey(info.address), { owner, data: Buffer.from(decodeBase64(info.dataB64)), executable: info.executable, lamports: 0 }, owner);
  if (!account.mint.equals(new PublicKey(target.asset.mint)) || !account.isInitialized) throw new Error('Token asset differs');
  return account.amount;
}

export function balanceDiffs(targets: BalanceTarget[], addresses: Address[], before: (AccountInfo | null)[], after: (AccountInfo | null)[]): SimulationCheck['diffs'] {
  return targets.map(t => {
    const i = addresses.indexOf(t.account);
    if (i < 0 || before[i] === undefined || after[i] === undefined) throw new Error('Missing balance state');
    return { ...t, before: balance(before[i], t).toString(), after: balance(after[i], t).toString() };
  });
}
