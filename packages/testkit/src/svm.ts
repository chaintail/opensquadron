// Adapted from perps-sim/src/{svm,harness}.mjs; ISC notice in ../NOTICE.
import { createRequire } from 'node:module';
import { PublicKey, Transaction } from '@solana/web3.js';
import type { VersionedTransaction } from '@solana/web3.js';
import type { LiteSvm } from 'litesvm/dist/internal.js';
import { JUPITER_PROGRAM_FIXTURE, fixtureAvailable, loadFeatures, loadSnapshot, readFixture } from './fixtures.ts';
import type { Snapshot, SnapshotName } from './fixtures.ts';
import { JUP, PERC, SQUADS } from './addresses.ts';

// 1.6.3's public wrapper uses Kit. The native bytes API preserves web3.js 1.x compatibility.
const native = createRequire(import.meta.url)('litesvm/dist/internal.js') as typeof import('litesvm/dist/internal.js');
export const { Clock, FeatureSet } = native;
export interface SvmAccount {
  lamports: bigint;
  data: Buffer;
  owner: PublicKey;
  executable: boolean;
}

export class Svm {
  readonly inner: LiteSvm;
  readonly featuresDeactivated: number;

  constructor() {
    const features = FeatureSet.allEnabled();
    const statuses = loadFeatures();
    const known = features.getActiveFeatures().map(bytes => new PublicKey(bytes).toBase58());
    if (known.length !== Object.keys(statuses).length || known.some(id => !Object.hasOwn(statuses, id))) {
      throw new Error('Runtime feature set does not match the pinned mainnet feature set');
    }
    let disabled = 0;
    for (const [id, slot] of Object.entries(statuses)) {
      if (slot === null) { features.deactivate(new PublicKey(id).toBytes()); disabled++; }
    }
    const inner = native.LiteSvm.default();
    inner.setFeatureSet(features);
    inner.setBuiltins();
    inner.setLamports(10n ** 18n);
    inner.setSysvars();
    inner.setPrecompiles();
    inner.setDefaultPrograms();
    inner.setSigverify(true);
    inner.setBlockhashCheck(true);
    this.inner = inner;
    this.featuresDeactivated = disabled;
  }

  addProgram(id: PublicKey): void {
    this.inner.addProgram(id.toBytes(), readFixture(`programs/${id.toBase58()}.so`));
  }
  setAccount(key: PublicKey, account: SvmAccount): void {
    this.inner.setAccount(key.toBytes(), new native.Account(account.lamports, account.data, account.owner.toBytes(), account.executable, 0n));
  }
  getAccount(key: PublicKey): SvmAccount | null {
    const account = this.inner.getAccount(key.toBytes());
    if (!account || account.lamports() === 0n) return null;
    return { lamports: account.lamports(), data: Buffer.from(account.data()), owner: new PublicKey(account.owner()), executable: account.executable() };
  }
  airdrop(key: PublicKey, lamports: bigint): void {
    const result = this.inner.airdrop(key.toBytes(), lamports);
    if (result instanceof native.FailedTransactionMetadata) throw new Error(`Local airdrop failed: ${result.toString()}`);
  }
  minimumBalanceForRentExemption(size: number | bigint): bigint { return this.inner.minimumBalanceForRentExemption(BigInt(size)); }
  latestBlockhash(): string { return this.inner.latestBlockhash(); }
  expireBlockhash(): void { this.inner.expireBlockhash(); }
  getClock(): InstanceType<typeof Clock> { return this.inner.getClock(); }
  setClock(clock: InstanceType<typeof Clock>): void { this.inner.setClock(clock); }
  sendTransaction(transaction: Transaction | VersionedTransaction) {
    const bytes = transaction.serialize();
    return transaction instanceof Transaction ? this.inner.sendLegacyTransaction(bytes) : this.inner.sendVersionedTransaction(bytes);
  }
}

export function makeSvm(options: { snapshot?: Snapshot | SnapshotName; programs?: readonly PublicKey[]; clockSkewSec?: number } = {}): Svm {
  const name = typeof options.snapshot === 'string' ? options.snapshot : 'jupiter';
  const snapshot = typeof options.snapshot === 'object' ? options.snapshot : loadSnapshot(name);
  // The Jupiter program is not redistributed: load it when fetched, otherwise Squads-only tests still run and
  // tests that execute Jupiter skip through skipWithoutJupiter. An explicit `programs` list still fails if absent.
  const jupiter = fixtureAvailable(JUPITER_PROGRAM_FIXTURE) ? [JUP.program] : [];
  const programs = options.programs ?? (name === 'jupiter' ? [SQUADS.program, ...jupiter] : [SQUADS.program, PERC.core, PERC.matcher]);
  const svm = new Svm();
  for (const program of programs) svm.addProgram(program);
  for (const [address, account] of Object.entries(snapshot.accounts)) {
    svm.setAccount(new PublicKey(address), {
      ...account, lamports: BigInt(account.lamports), owner: new PublicKey(account.owner), data: Buffer.from(account.data, 'base64'),
    });
  }
  const slot = BigInt(snapshot.slot) + 1n;
  const clock = svm.getClock();
  svm.setClock(new Clock(slot, clock.epochStartTimestamp, slot / 432000n, slot / 432000n + 1n, BigInt(snapshot.blockTime + (options.clockSkewSec ?? 1))));
  return svm;
}

/** Move local chain time explicitly; no sleep and no wall-clock dependency. */
export function advance(svm: Svm, { slots = 1n, secs = 0n }: { slots?: bigint; secs?: bigint } = {}): void {
  if (slots < 0n || secs < 0n) throw new RangeError('Local chain time cannot move backwards');
  const clock = svm.getClock();
  svm.setClock(new Clock(clock.slot + slots, clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch, clock.unixTimestamp + secs));
  svm.expireBlockhash();
}
