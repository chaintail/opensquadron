import type {
  AccountInfo, Address, Blockhash, Commitment, LookupTable, ProgramAccountFilter, Reading, ReadOptions, Rpc,
  SendOptions, Sig, SignatureStatus, SimulateOptions, SimulationResult, U64, VerifiedRead,
} from '@opensquadron/contracts';
import { account, address, balanceDiffs, bytes, context, decodeLookupTable, hash, mintDecimals, sameAccount, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, tokenBalance } from './accounts.ts';
import { CLOCK_SYSVAR, clockAgreement, MAX_SLOT_GAP } from './clock.ts';
import type { ClockRead } from './clock.ts';
import { EndpointUnavailableError, Transport } from './transport.ts';
import { verificationEndpoint } from './domains.ts';
import {
  clampPriorityFee, classifyConfirmationStatus, normalizePriorityFeeOptions, TransactionExpiredError,
} from './fees.ts';
import type { PriorityFeeOptions, ResolvedPriorityFeeOptions } from './fees.ts';
import { array, base64, errorJson, natural, object, ProtocolError, string, u64 } from './wire.ts';

type ClientOptions = ConstructorParameters<typeof Transport>[1] & { commitment?: Commitment; priorityFee?: PriorityFeeOptions };
type ConfirmOptions = { commitment?: Commitment; lastValidBlockHeight?: number; timeoutMs?: number; pollIntervalMs?: number };
function commitment(value: unknown): Commitment {
  if (value !== 'processed' && value !== 'confirmed' && value !== 'finalized') throw new ProtocolError('Invalid commitment');
  return value;
}
function options(o: ReadOptions, fallback: Commitment): Record<string, unknown> {
  if (o.minContextSlot !== undefined && (!Number.isSafeInteger(o.minContextSlot) || o.minContextSlot < 0)) throw new Error('Invalid minContextSlot');
  return { commitment: commitment(o.commitment ?? fallback), ...(o.minContextSlot === undefined ? {} : { minContextSlot: o.minContextSlot }) };
}
function tx(value: string): string {
  if (!base64(value)) throw new Error('Empty transaction');
  return value;
}

/** Read-path failover is separate from the pinned, fail-closed signing-path read. */
export class SolanaRpc implements Rpc {
  readonly endpoint: string;
  readonly #transport: Transport;
  readonly #commitment: Commitment;
  readonly #priorityFee: ResolvedPriorityFeeOptions;
  constructor(endpoints: string[], o: ClientOptions = {}) {
    this.#transport = new Transport(endpoints, o);
    this.endpoint = this.#transport.endpoints[0]!;
    this.#commitment = commitment(o.commitment ?? 'confirmed');
    this.#priorityFee = normalizePriorityFeeOptions(o.priorityFee);
  }
  async getAccount(key: Address, o: ReadOptions = {}): Promise<AccountInfo | null> {
    address(key);
    const result = await this.#transport.call('getAccountInfo', [key, { ...options(o, this.#commitment), encoding: 'base64' }]);
    const c = context(result.value, o.minContextSlot);
    return account(c.value, key, c.slot);
  }
  async #accounts(keys: Address[], o: ReadOptions, pinned?: string) {
    keys.forEach(address);
    const config = { ...options(o, this.#commitment), encoding: 'base64' };
    const chunks: Promise<{ accounts: (AccountInfo | null)[]; slots: number[] }>[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const part = keys.slice(i, i + 100);
      chunks.push(this.#transport.call('getMultipleAccounts', [part, config], pinned).then(result => {
        const c = context(result.value, o.minContextSlot);
        const values = array(c.value);
        if (values.length !== part.length) throw new ProtocolError('Account count differs');
        return { accounts: values.map((value, j) => account(value, part[j]!, c.slot)), slots: part.map(() => c.slot) };
      }));
    }
    const results = await Promise.all(chunks);
    return { accounts: results.flatMap(r => r.accounts), slots: results.flatMap(r => r.slots) };
  }
  async getAccounts(keys: Address[], o: ReadOptions = {}): Promise<(AccountInfo | null)[]> {
    return (await this.#accounts(keys, o)).accounts;
  }
  #signingConfig(keys: Address[], o: ReadOptions): ReadOptions & { commitment: Commitment } {
    if (!keys.length) throw new Error('Verification requires accounts');
    if (keys.length > 100) throw new Error('Verification supports at most 100 accounts per snapshot');
    const config = { ...o, commitment: commitment(o.commitment ?? this.#commitment) };
    options(config, this.#commitment);
    keys.forEach(address);
    if (config.commitment === 'processed') throw new Error('Signing commitment must be confirmed or finalized');
    return config;
  }
  /** Reads `keys` once from each leg of the first readable independent pair. Neither leg can switch afterwards. */
  async #pair(keys: Address[], config: ReadOptions) {
    const candidates = this.#transport.endpoints.map(verificationEndpoint);
    if (new Set(candidates.map(c => c.domain)).size < 2) throw new Error('Verification requires two independent RPC domains');
    // Find a readable primary before selecting a pair. Once the second leg is
    // selected neither leg can switch endpoint, including during reconciliation.
    for (let i = 0; i < candidates.length; i++) {
      const first = candidates[i]!;
      const second = candidates.slice(i + 1).find(c => c.domain !== first.domain);
      if (!second) break;
      let a;
      try { a = await this.#accounts(keys, config, first.endpoint); }
      catch (error) {
        if (error instanceof EndpointUnavailableError) continue;
        throw error;
      }
      const b = await this.#accounts(keys, config, second.endpoint);
      return { first: first.endpoint, second: second.endpoint, a, b };
    }
    throw new EndpointUnavailableError('RPC endpoints unavailable');
  }
  async readVerified(keys: Address[], o: ReadOptions = {}): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
    keys = [...keys];
    const config = this.#signingConfig(keys, o);
    const pair = await this.#pair(keys, config), { first, second } = pair;
    let { a, b } = pair;
    let match = a.accounts.every((item, j) => sameAccount(item, b.accounts[j]!));
    if (!match) {
      const aligned = { ...config, minContextSlot: Math.max(...a.slots, ...b.slots) };
      [a, b] = await Promise.all([
        this.#accounts(keys, aligned, first), this.#accounts(keys, aligned, second),
      ]);
      match = a.accounts.every((item, j) => sameAccount(item, b.accounts[j]!));
    }
    if (a.slots.some((slot, j) => Math.abs(slot - b.slots[j]!) > MAX_SLOT_GAP)) throw new Error('Verification slot gap exceeds 150');
    const read: VerifiedRead = {
      match, endpoints: [first, second],
      accounts: await Promise.all(a.accounts.map(async (item, j) => {
        const data = item ? bytes(item.dataB64) : new Uint8Array();
        const tagged = new Uint8Array(data.length + 1);
        tagged[0] = item ? 1 : 0;
        tagged.set(data, 1);
        return { address: keys[j]!, dataHash: await hash(tagged), slot: a.slots[j]! };
      })),
    };
    // A mismatch supplies evidence, but no account payload for a caller to accidentally use.
    return { accounts: match ? a.accounts : [], read };
  }
  /**
   * The Clock sysvar from both legs of the signing pair. Clock bytes change every slot, so two honest
   * endpoints never agree byte for byte; `clockAgreement` is the written rule that replaces the byte
   * comparison for this one account, and the earlier of the two clocks is returned.
   */
  async readClock(o: ReadOptions = {}): Promise<ClockRead> {
    const keys = [CLOCK_SYSVAR];
    const config = this.#signingConfig(keys, o);
    const { first, second, a, b } = await this.#pair(keys, config);
    const slots: [number, number] = [a.slots[0]!, b.slots[0]!];
    if (Math.abs(slots[0] - slots[1]) > MAX_SLOT_GAP) throw new Error('Verification slot gap exceeds 150');
    const clock = clockAgreement(a.accounts[0] ?? null, b.accounts[0] ?? null);
    return { clock, read: { match: clock !== null, endpoints: [first, second], slots } };
  }
  async getProgramAccounts(programId: Address, filters: ProgramAccountFilter[], o: ReadOptions = {}): Promise<AccountInfo[]> {
    address(programId);
    const rpcFilters = filters.map(f => 'memcmp' in f
      ? { memcmp: { offset: f.memcmp.offset, bytes: f.memcmp.bytesB58 } } : f);
    const result = await this.#transport.call('getProgramAccounts', [programId, {
      ...options(o, this.#commitment), encoding: 'base64', withContext: true, filters: rpcFilters,
    }]);
    const c = context(result.value, o.minContextSlot);
    return array(c.value).map(item => {
      const row = object(item);
      const info = account(row.account, address(row.pubkey), c.slot);
      if (!info || info.owner !== programId) throw new ProtocolError('Invalid program account');
      return info;
    });
  }
  async getLatestBlockhash(o: ReadOptions = {}): Promise<Blockhash> {
    const result = await this.#transport.call('getLatestBlockhash', [options(o, this.#commitment)]);
    const c = context(result.value, o.minContextSlot);
    const value = object(c.value);
    return { blockhash: address(value.blockhash), lastValidBlockHeight: natural(value.lastValidBlockHeight), slot: c.slot };
  }
  async #simulate(txB64: string, o: SimulateOptions, pinned?: string, minContextSlot?: number): Promise<SimulationResult> {
    if (o.sigVerify && o.replaceRecentBlockhash) throw new Error('Signature verification cannot replace the blockhash');
    o.accounts?.forEach(address);
    const result = await this.#transport.call('simulateTransaction', [tx(txB64), {
      encoding: 'base64', sigVerify: o.sigVerify, replaceRecentBlockhash: o.replaceRecentBlockhash,
      commitment: commitment(o.commitment ?? this.#commitment),
      ...(minContextSlot === undefined ? {} : { minContextSlot }),
      ...(o.accounts ? { accounts: { encoding: 'base64', addresses: o.accounts } } : {}),
    }], pinned);
    const c = context(result.value, minContextSlot);
    const value = object(c.value);
    const simulation: SimulationResult = { err: errorJson(value.err), logs: value.logs === null ? [] : array(value.logs).map(string), slot: c.slot };
    if (value.unitsConsumed !== undefined) simulation.unitsConsumed = natural(value.unitsConsumed);
    if (value.accounts !== undefined && value.accounts !== null) {
      const accounts = array(value.accounts);
      if (!o.accounts || accounts.length !== o.accounts.length) throw new ProtocolError('Simulation account count differs');
      simulation.accounts = accounts.map((item, i) => account(item, o.accounts![i]!, c.slot));
    }
    return simulation;
  }
  simulate(txB64: string, o: SimulateOptions): Promise<SimulationResult> { return this.#simulate(txB64, o); }
  async send(txB64: string, o: SendOptions = {}): Promise<Sig> {
    const result = await this.#transport.call('sendTransaction', [tx(txB64), { ...o, encoding: 'base64', preflightCommitment: this.#commitment }]);
    const signature = string(result.value);
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw new ProtocolError('Invalid signature');
    return signature;
  }
  async #signatureStatuses(signatures: Sig[], pinned?: string) {
    const result = await this.#transport.call('getSignatureStatuses', [signatures, { searchTransactionHistory: true }], pinned);
    const c = context(result.value);
    const values = array(c.value);
    if (values.length !== signatures.length) throw new ProtocolError('Signature count differs');
    const statuses: (SignatureStatus | null)[] = values.map((item, j) => {
      if (item === null) return null;
      const row = object(item);
      return { signature: signatures[j]!, slot: natural(row.slot), err: errorJson(row.err),
        confirmationStatus: row.confirmationStatus === null ? null : commitment(row.confirmationStatus) };
    });
    return statuses;
  }
  async getSignatureStatuses(signatures: Sig[]): Promise<(SignatureStatus | null)[]> {
    const chunks: Promise<(SignatureStatus | null)[]>[] = [];
    for (let i = 0; i < signatures.length; i += 256) chunks.push(this.#signatureStatuses(signatures.slice(i, i + 256)));
    return (await Promise.all(chunks)).flat();
  }
  async getSolBalance(key: Address, o: ReadOptions = {}): Promise<Reading<U64>> {
    address(key);
    const result = await this.#transport.call('getBalance', [key, options(o, this.#commitment)]);
    const c = context(result.value, o.minContextSlot);
    return { value: u64(c.value), source: 'chain', observedAt: Date.now(), slot: c.slot, endpoint: result.endpoint, stale: false };
  }
  async getTokenBalances(owner: Address, o: ReadOptions = {}) {
    address(owner);
    return (await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(async programId => {
      const result = await this.#transport.call('getTokenAccountsByOwner', [owner, { programId }, { ...options(o, this.#commitment), encoding: 'base64' }]);
      const c = context(result.value, o.minContextSlot);
      return array(c.value).map(item => {
        const row = object(item);
        const info = account(row.account, address(row.pubkey), c.slot);
        if (!info || info.owner !== programId) throw new ProtocolError('Invalid token program');
        const balance = tokenBalance(info);
        if (balance.owner !== owner) throw new ProtocolError('Token owner differs');
        const amount: Reading<U64> = { value: balance.amount, source: 'chain', observedAt: Date.now(), slot: c.slot, endpoint: result.endpoint, stale: false };
        return { ...balance, amount };
      });
    }))).flat();
  }
  /** The contract's `LookupTable` shape; `decodeLookupTable` still gives the web3.js object. */
  async getLookupTable(key: Address, o: ReadOptions = {}): Promise<LookupTable | null> {
    const info = await this.getAccount(key, o);
    if (!info) return null;
    const { state } = decodeLookupTable(info);
    return {
      address: info.address,
      authority: state.authority ? state.authority.toBase58() : null,
      deactivationSlot: state.deactivationSlot.toString(),
      lastExtendedSlot: state.lastExtendedSlot,
      lastExtendedSlotStartIndex: state.lastExtendedSlotStartIndex,
      addresses: state.addresses.map(a => a.toBase58()),
    };
  }
  async simulateWithDiffs(txB64: string, o: SimulateOptions & { accounts: Address[] }) {
    const before = await this.#accounts(o.accounts, { commitment: o.commitment }, this.endpoint);
    const simulation = await this.#simulate(txB64, o, this.endpoint, Math.max(0, ...before.slots));
    if (simulation.err !== null) return { simulation, diffs: [] };
    if (!simulation.accounts) throw new ProtocolError('Simulation omitted post-state');
    const tokens = [...before.accounts, ...simulation.accounts].filter((info): info is AccountInfo =>
      info !== null && [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(info.owner)).map(tokenBalance);
    const mints = [...new Set(tokens.map(token => token.mint))];
    const mintInfos = await this.#accounts(mints, { commitment: o.commitment, minContextSlot: simulation.slot }, this.endpoint);
    const decimals = new Map<Address, number>();
    mintInfos.accounts.forEach((info, i) => {
      if (!info || tokens.some(token => token.mint === mints[i] && token.tokenProgram !== info.owner)) throw new ProtocolError('Invalid token mint owner');
      decimals.set(mints[i]!, mintDecimals(info));
    });
    return { simulation, diffs: balanceDiffs(before.accounts, simulation.accounts, o.accounts, decimals) };
  }
  async #priorityFeeFrom(writableAccounts: Address[], percentile: number, endpoint: string) {
    const result = await this.#transport.call('getRecentPrioritizationFees', [writableAccounts], endpoint);
    const fees = array(result.value).map(item => {
      const row = object(item);
      return { fee: BigInt(u64(row.prioritizationFee)), slot: natural(row.slot) };
    }).sort((a, b) => a.fee < b.fee ? -1 : a.fee > b.fee ? 1 : 0);
    if (!fees.length) throw new ProtocolError('No recent priority fees');
    const selected = fees[Math.max(0, Math.ceil(percentile * fees.length / 100) - 1)]!;
    return { fee: selected.fee, slot: selected.slot, endpoint: result.endpoint };
  }
  /**
   * Nearest-rank percentile in exact micro-lamports per compute unit, clamped to `[floor, ceiling]`
   * (defaults: 10,000 to 50,000). When multiple endpoints are configured, up to two endpoints are
   * sampled and the higher fee within the ceiling is returned; no float arithmetic.
   */
  async getPriorityFee(writableAccounts: Address[] = [], percentile = 75, o?: PriorityFeeOptions): Promise<Reading<U64>> {
    writableAccounts.forEach(address);
    if (!Number.isInteger(percentile) || percentile < 0 || percentile > 100) throw new Error('Invalid fee percentile');
    if (writableAccounts.length > 128) throw new Error('At most 128 writable fee accounts');
    const bounds = o === undefined ? this.#priorityFee : normalizePriorityFeeOptions({
      floorMicroLamports: o.floorMicroLamports ?? this.#priorityFee.floorMicroLamports,
      ceilingMicroLamports: o.ceilingMicroLamports ?? this.#priorityFee.ceilingMicroLamports,
    });
    const endpoints = this.#transport.endpoints;
    const samples: { fee: bigint; slot: number; endpoint: string }[] = [];
    const errors: unknown[] = [];
    const settled = await Promise.allSettled(endpoints.slice(0, 2).map(ep => this.#priorityFeeFrom(writableAccounts, percentile, ep)));
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') samples.push(outcome.value);
      else errors.push(outcome.reason);
    }
    for (let i = 2; i < endpoints.length && samples.length < 2; i++) {
      try { samples.push(await this.#priorityFeeFrom(writableAccounts, percentile, endpoints[i]!)); }
      catch (error) { errors.push(error); }
    }
    if (!samples.length) {
      const protocol = errors.find(e => e instanceof ProtocolError);
      if (protocol) throw protocol;
      throw errors[0] ?? new EndpointUnavailableError('RPC endpoints unavailable');
    }
    let best = samples[0]!;
    for (const sample of samples.slice(1)) {
      if (sample.fee > best.fee) best = sample;
    }
    const clamped = clampPriorityFee(best.fee, bounds);
    return { value: clamped.toString(), source: 'chain', observedAt: Date.now(), endpoint: best.endpoint, slot: best.slot, stale: false };
  }
  #confirmationOptions(o: ConfirmOptions) {
    const desired = commitment(o.commitment ?? this.#commitment);
    const timeout = o.timeoutMs ?? 60_000;
    const interval = o.pollIntervalMs ?? 500;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || !Number.isSafeInteger(interval) || interval < 0 ||
        (o.lastValidBlockHeight !== undefined && (!Number.isSafeInteger(o.lastValidBlockHeight) || o.lastValidBlockHeight < 0))) throw new Error('Invalid confirmation options');
    return { desired, timeout, interval };
  }
  async confirm(signature: Sig, o: ConfirmOptions = {}): Promise<SignatureStatus> {
    const { desired, timeout, interval } = this.#confirmationOptions(o);
    const deadline = Date.now() + timeout;
    let landed = false;
    // Polling is read-only and never rebroadcasts or re-signs a transaction.
    while (Date.now() < deadline) {
      const status = (await this.getSignatureStatuses([signature]))[0] ?? null;
      const check = classifyConfirmationStatus({ signature, status, desiredCommitment: desired, everSeen: landed });
      if (check.state === 'failed') throw new Error(`Transaction failed: ${check.err}`);
      if (check.state === 'confirmed') return check.status;
      if (check.state === 'pending') landed = check.landed;
      if (o.lastValidBlockHeight !== undefined) {
        const height = await this.#transport.call('getBlockHeight', [{ commitment: desired }]);
        const blockHeight = natural(height.value);
        if (blockHeight > o.lastValidBlockHeight) {
          // Check history after observing expiry, on the same endpoint as the height.
          const latest = (await this.#signatureStatuses([signature], height.endpoint))[0] ?? null;
          const recheck = classifyConfirmationStatus({
            signature, status: latest, desiredCommitment: desired,
            blockHeight, lastValidBlockHeight: o.lastValidBlockHeight, everSeen: landed,
          });
          if (recheck.state === 'failed') throw new Error(`Transaction failed: ${recheck.err}`);
          if (recheck.state === 'confirmed') return recheck.status;
          if (recheck.state === 'expired') {
            throw new TransactionExpiredError({
              signature, lastValidBlockHeight: o.lastValidBlockHeight, blockHeight, endpoint: height.endpoint,
            });
          }
          landed = recheck.landed;
        }
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now()))));
    }
    throw new Error('Transaction confirmation timed out');
  }
  async sendAndConfirm(txB64: string, o: SendOptions & { lastValidBlockHeight: number; commitment?: Commitment; timeoutMs?: number; pollIntervalMs?: number }) {
    const { lastValidBlockHeight, commitment: desired, timeoutMs, pollIntervalMs, ...sendOptions } = o;
    this.#confirmationOptions({ lastValidBlockHeight, commitment: desired, timeoutMs, pollIntervalMs });
    const signature = await this.send(txB64, sendOptions);
    return this.confirm(signature, { lastValidBlockHeight, commitment: desired, timeoutMs, pollIntervalMs });
  }
}
