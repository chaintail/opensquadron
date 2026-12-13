import { TransactionExpiredError } from '@opensquadron/contracts';
import type {
  AccountInfo, Address, Blockhash, ClockRead, Commitment, ConfirmOptions, LookupTable, PriorityFeeOptions,
  ProgramAccountFilter, Reading, ReadOptions, RpcClient, RpcCompiledInstruction, RpcTransaction, SendOptions, Sig,
  SignatureHistoryEntry, SignatureHistoryOptions, SignatureStatus, SimulateOptions, SimulationResult,
  TransactionReadOptions, U64, VerifiedRead, VerifiedSignatureHistory, VerifiedTransactionRead,
} from '@opensquadron/contracts';
import { account, address, balanceDiffs, bytes, context, decodeLookupTable, hash, mintDecimals, sameAccount, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, tokenBalance } from './accounts.ts';
import { CLOCK_SYSVAR, clockAgreement, MAX_SLOT_GAP } from './clock.ts';
import { evaluateBlockhashExpiry, parseEpochInfo } from './expiry.ts';
import type { BlockhashExpiryDecision, EndpointHeightReading } from './expiry.ts';
import { EndpointUnavailableError, HttpError, Transport } from './transport.ts';
import type { TransportCallOptions, TransportOptions } from './transport.ts';
import { historyContext, type StaticHistoryHeader } from './history.ts';
import { balanceTarget, historyBalance, type HistoryBalance, type HistoryBalanceTarget } from './historyBalance.ts';
import { verificationEndpoint } from './domains.ts';
import { clampPriorityFee, classifyConfirmationStatus, normalizePriorityFeeOptions } from './fees.ts';
import type { ResolvedPriorityFeeOptions } from './fees.ts';
import { array, base64, ContextSlotBehindError, EndpointBehindError, errorJson, integer, natural, object, ProtocolError, RpcError, string, u64 } from './wire.ts';

/**
 * Bounded backoff delays (ms) when a pinned verification endpoint is behind `minContextSlot`
 * (JSON-RPC `-32016` or context slot < `minContextSlot`). A Solana slot is ~400 ms; 3 retries
 * at 800 ms (~2 slots), 2,000 ms (~5 slots) and 4,000 ms (~10 slots) total 6.8 s (~17 slots)
 * within a 12 s wall-clock ceiling (~30 slots), staying within tight RPC request budgets.
 */
export const DEFAULT_SLOT_BEHIND_DELAYS_MS: readonly number[] = Object.freeze([800, 2_000, 4_000]);
/** Hard wall-clock ceiling (ms) for retrying a lagging verification endpoint, including round-trips. */
export const DEFAULT_SLOT_BEHIND_MAX_WAIT_MS = 12_000;

export type VerifiedReadOptions = ReadOptions & { signal?: AbortSignal };
export type VerifiedSignatureHistoryOptions = SignatureHistoryOptions & { signal?: AbortSignal };

type ClientOptions = TransportOptions & {
  commitment?: Commitment;
  priorityFee?: PriorityFeeOptions;
  /** Backoff delays (ms) between retries when a verified read endpoint is behind minContextSlot. */
  slotBehindDelaysMs?: readonly number[];
  /** Hard wall-clock ceiling (ms) for retrying a lagging verified read endpoint. */
  slotBehindMaxWaitMs?: number;
};

function sanitizeEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return endpoint;
  }
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
const SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
function commitment(value: unknown): Commitment {
  if (value !== 'processed' && value !== 'confirmed' && value !== 'finalized') throw new ProtocolError('Invalid commitment');
  return value;
}
function verifiedCommitment(value: Commitment | undefined, fallback: Commitment): 'confirmed' | 'finalized' {
  const resolved = commitment(value ?? fallback);
  if (resolved === 'processed') throw new Error('Signing commitment must be confirmed or finalized');
  return resolved;
}
function sig(value: unknown): Sig {
  const s = string(value);
  if (!SIG_PATTERN.test(s)) throw new ProtocolError('Invalid signature');
  return s;
}
function compiledInstruction(value: unknown): RpcCompiledInstruction {
  const row = object(value);
  return {
    programIdIndex: natural(row.programIdIndex),
    accounts: array(row.accounts).map(natural),
    data: string(row.data),
  };
}
function sameInstructions(a: readonly RpcCompiledInstruction[], b: readonly RpcCompiledInstruction[]): boolean {
  return a.length === b.length && a.every((ix, i) => {
    const other = b[i]!;
    return ix.programIdIndex === other.programIdIndex
      && ix.data === other.data
      && ix.accounts.length === other.accounts.length
      && ix.accounts.every((acc, j) => acc === other.accounts[j]);
  });
}
function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((v, i) => v === right[i]);
}
function sameTransaction(a: RpcTransaction | null, b: RpcTransaction | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.slot !== b.slot || (a.blockTime ?? null) !== (b.blockTime ?? null)) return false;
  if (!sameStrings(a.transaction.signatures, b.transaction.signatures)) return false;
  if (!sameStrings(a.transaction.message.accountKeys, b.transaction.message.accountKeys)) return false;
  if (!sameInstructions(a.transaction.message.instructions, b.transaction.message.instructions)) return false;
  if (a.meta === null || b.meta === null) return a.meta === b.meta;
  if (a.meta.err !== b.meta.err) return false;
  if (!sameStrings(a.meta.loadedAddresses?.writable, b.meta.loadedAddresses?.writable)) return false;
  if (!sameStrings(a.meta.loadedAddresses?.readonly, b.meta.loadedAddresses?.readonly)) return false;
  if ((a.meta.innerInstructions === undefined) !== (b.meta.innerInstructions === undefined)) return false;
  const innerA = a.meta.innerInstructions ?? [];
  const innerB = b.meta.innerInstructions ?? [];
  return innerA.length === innerB.length && innerA.every((group, i) =>
    group.index === innerB[i]!.index && sameInstructions(group.instructions, innerB[i]!.instructions),
  );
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
export class SolanaRpc implements RpcClient {
  readonly endpoint: string;
  readonly #transport: Transport;
  readonly #commitment: Commitment;
  readonly #priorityFee: ResolvedPriorityFeeOptions;
  readonly #signal: AbortSignal | undefined;
  readonly #slotBehindDelaysMs: readonly number[];
  readonly #slotBehindMaxWaitMs: number;
  constructor(endpoints: string[], o: ClientOptions = {}) {
    this.#transport = new Transport(endpoints, o);
    this.endpoint = this.#transport.endpoints[0]!;
    this.#commitment = commitment(o.commitment ?? 'confirmed');
    this.#priorityFee = normalizePriorityFeeOptions(o.priorityFee);
    this.#signal = o.signal;
    if (o.slotBehindDelaysMs !== undefined) {
      for (const delay of o.slotBehindDelaysMs) {
        if (!Number.isSafeInteger(delay) || delay < 0) throw new Error('Invalid slotBehindDelaysMs');
      }
      this.#slotBehindDelaysMs = [...o.slotBehindDelaysMs];
    } else if (o.retryDelayMs === 0) {
      // Preserve the bounded attempt count without real-time sleeps when tests configure retryDelayMs: 0.
      this.#slotBehindDelaysMs = DEFAULT_SLOT_BEHIND_DELAYS_MS.map(() => 0);
    } else {
      this.#slotBehindDelaysMs = DEFAULT_SLOT_BEHIND_DELAYS_MS;
    }
    const maxWait = o.slotBehindMaxWaitMs ?? DEFAULT_SLOT_BEHIND_MAX_WAIT_MS;
    if (!Number.isSafeInteger(maxWait) || maxWait < 0) throw new Error('Invalid slotBehindMaxWaitMs');
    this.#slotBehindMaxWaitMs = maxWait;
  }
  /** Returns the active JSON-RPC and `getMultipleAccounts` batch limits for an endpoint. */
  endpointBatchLimits(endpoint = this.endpoint): { batchSize: number; accountsBatchSize: number } {
    const resolved = new URL(endpoint).href;
    return {
      batchSize: this.#transport.batchLimit(resolved),
      accountsBatchSize: this.#transport.accountsLimit(resolved),
    };
  }
  async getAccount(key: Address, o: ReadOptions = {}): Promise<AccountInfo | null> {
    address(key);
    const result = await this.#transport.call('getAccountInfo', [key, { ...options(o, this.#commitment), encoding: 'base64' }]);
    const c = context(result.value, o.minContextSlot);
    return account(c.value, key, c.slot);
  }
  async #fetchAccountChunk(
    part: Address[],
    config: Record<string, unknown>,
    minContextSlot: number | undefined,
    endpoint: string,
    allowFallback: boolean,
    callOptions?: TransportCallOptions,
  ): Promise<{ accounts: (AccountInfo | null)[]; slots: number[] }> {
    try {
      const result = await this.#transport.call('getMultipleAccounts', [part, config], endpoint, callOptions);
      const c = context(result.value, minContextSlot);
      const values = array(c.value);
      if (values.length !== part.length) throw new ProtocolError('Account count differs');
      return { accounts: values.map((value, j) => account(value, part[j]!, c.slot)), slots: part.map(() => c.slot) };
    } catch (error) {
      if (allowFallback && part.length > 1 && error instanceof HttpError && (error.status === 403 || error.status === 413)) {
        const smaller = this.#transport.reduceAccountsLimit(endpoint, part.length);
        if (smaller !== null) {
          const subChunks: Promise<{ accounts: (AccountInfo | null)[]; slots: number[] }>[] = [];
          for (let i = 0; i < part.length; i += smaller) {
            subChunks.push(this.#fetchAccountChunk(part.slice(i, i + smaller), config, minContextSlot, endpoint, false, callOptions));
          }
          const results = await Promise.all(subChunks);
          return { accounts: results.flatMap(r => r.accounts), slots: results.flatMap(r => r.slots) };
        }
      }
      throw error;
    }
  }
  async #accountsOnEndpoint(keys: Address[], o: ReadOptions, endpoint: string, callOptions?: TransportCallOptions) {
    const config = { ...options(o, this.#commitment), encoding: 'base64' };
    const limit = this.#transport.accountsLimit(endpoint);
    const chunks: Promise<{ accounts: (AccountInfo | null)[]; slots: number[] }>[] = [];
    for (let i = 0; i < keys.length; i += limit) {
      chunks.push(this.#fetchAccountChunk(keys.slice(i, i + limit), config, o.minContextSlot, endpoint, true, callOptions));
    }
    const results = await Promise.all(chunks);
    return { accounts: results.flatMap(r => r.accounts), slots: results.flatMap(r => r.slots) };
  }
  async #withSlotBehindRetry<T>(
    endpoint: string,
    minContextSlot: number | undefined,
    signal: AbortSignal | undefined,
    read: (callOptions: TransportCallOptions) => Promise<T>,
  ): Promise<T> {
    const effectiveSignal = combineSignals(this.#signal, signal);
    if (effectiveSignal?.aborted) throw abortReason(effectiveSignal);
    const startedAt = Date.now();
    const deadline = startedAt + this.#slotBehindMaxWaitMs;
    for (let attempt = 0; ; attempt++) {
      if (effectiveSignal?.aborted) throw abortReason(effectiveSignal);
      const remaining = deadline - Date.now();
      const callOptions: TransportCallOptions = {
        passThroughSlotLag: true,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        ...(attempt > 0 && this.#slotBehindMaxWaitMs > 0 ? { timeoutMs: Math.max(1, remaining) } : {}),
      };
      try {
        return await read(callOptions);
      } catch (error) {
        if (effectiveSignal?.aborted) throw abortReason(effectiveSignal);
        let observedSlot: number | undefined;
        let requiredSlot: number;
        if (error instanceof RpcError && error.code === -32016) {
          observedSlot = error.contextSlot;
          requiredSlot = minContextSlot ?? 0;
        } else if (error instanceof ContextSlotBehindError) {
          observedSlot = error.observedSlot;
          requiredSlot = error.minContextSlot;
        } else {
          throw error;
        }
        const now = Date.now();
        const elapsedMs = Math.max(0, now - startedAt);
        const slotsBehind = observedSlot !== undefined && requiredSlot > observedSlot
          ? requiredSlot - observedSlot
          : undefined;
        const delay = this.#slotBehindDelaysMs[attempt];
        if (delay === undefined || this.#slotBehindMaxWaitMs === 0 || now + delay > deadline) {
          throw new EndpointBehindError({
            endpoint: sanitizeEndpoint(endpoint),
            minContextSlot: requiredSlot,
            ...(observedSlot !== undefined ? { observedSlot } : {}),
            ...(slotsBehind !== undefined ? { slotsBehind } : {}),
            attempts: attempt + 1,
            elapsedMs,
            cause: error,
          });
        }
        await sleepAbortable(delay, effectiveSignal);
      }
    }
  }
  async #accountsVerified(keys: Address[], o: ReadOptions, endpoint: string, signal?: AbortSignal) {
    return this.#withSlotBehindRetry(endpoint, o.minContextSlot, signal, callOptions =>
      this.#accountsOnEndpoint(keys, o, endpoint, callOptions),
    );
  }
  async #accounts(keys: Address[], o: ReadOptions, pinned?: string) {
    keys.forEach(address);
    options(o, this.#commitment);
    if (!keys.length) return { accounts: [] as (AccountInfo | null)[], slots: [] as number[] };
    if (pinned !== undefined) return this.#accountsOnEndpoint(keys, o, pinned);
    let failure: unknown;
    for (const endpoint of this.#transport.endpoints) {
      try {
        return await this.#accountsOnEndpoint(keys, o, endpoint);
      } catch (error) {
        if (error instanceof EndpointUnavailableError || error instanceof ProtocolError) {
          failure = error;
          continue;
        }
        throw error;
      }
    }
    if (failure instanceof ProtocolError) throw failure;
    throw new EndpointUnavailableError('RPC endpoints unavailable', { cause: failure });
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
  /** Runs `read` once on each leg of the first readable independent pair. Neither leg can switch afterwards. */
  async #pair<T>(read: (endpoint: string) => Promise<T>): Promise<{ first: string; second: string; a: T; b: T }> {
    const candidates = this.#transport.endpoints.map(verificationEndpoint);
    if (new Set(candidates.map(c => c.domain)).size < 2) throw new Error('Verification requires two independent RPC domains');
    // Find a readable primary before selecting a pair. Once the second leg is
    // selected neither leg can switch endpoint, including during reconciliation.
    let failure: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const first = candidates[i]!;
      const second = candidates.slice(i + 1).find(c => c.domain !== first.domain);
      if (!second) break;
      let a: T;
      try { a = await read(first.endpoint); }
      catch (error) {
        if (error instanceof EndpointUnavailableError) { failure = error; continue; }
        throw error;
      }
      const b = await read(second.endpoint);
      return { first: first.endpoint, second: second.endpoint, a, b };
    }
    // The cause keeps a rate limit visible to callers (`rateLimitOf`).
    throw new EndpointUnavailableError('RPC endpoints unavailable', { cause: failure });
  }
  async readVerified(keys: Address[], o: VerifiedReadOptions = {}): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
    keys = [...keys];
    const { signal, ...readOpts } = o;
    const config = this.#signingConfig(keys, readOpts);
    const pair = await this.#pair(endpoint => this.#accountsVerified(keys, config, endpoint, signal)), { first, second } = pair;
    let { a, b } = pair;
    let match = a.accounts.every((item, j) => sameAccount(item, b.accounts[j]!));
    if (!match) {
      const aligned = { ...config, minContextSlot: Math.max(...a.slots, ...b.slots) };
      const pairAbort = new AbortController();
      const legSignal = combineSignals(signal, pairAbort.signal);
      try {
        [a, b] = await Promise.all([
          this.#accountsVerified(keys, aligned, first, legSignal),
          this.#accountsVerified(keys, aligned, second, legSignal),
        ]);
      } finally {
        pairAbort.abort();
      }
      match = a.accounts.every((item, j) => sameAccount(item, b.accounts[j]!));
    }
    const allSlots = [...a.slots, ...b.slots];
    if (allSlots.length && Math.max(...allSlots) - Math.min(...allSlots) > MAX_SLOT_GAP) {
      throw new Error('Verification slot gap exceeds 150');
    }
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
  async readClock(o: VerifiedReadOptions = {}): Promise<ClockRead> {
    const keys = [CLOCK_SYSVAR];
    const { signal, ...readOpts } = o;
    const config = this.#signingConfig(keys, readOpts);
    const { first, second, a, b } = await this.#pair(endpoint => this.#accountsVerified(keys, config, endpoint, signal));
    const slots: [number, number] = [a.slots[0]!, b.slots[0]!];
    if (Math.abs(slots[0] - slots[1]) > MAX_SLOT_GAP) throw new Error('Verification slot gap exceeds 150');
    const clock = clockAgreement(a.accounts[0] ?? null, b.accounts[0] ?? null);
    return { clock, read: { match: clock !== null, endpoints: [first, second], slots } };
  }
  async #signaturesForAddress(
    key: Address,
    config: Record<string, unknown>,
    pinned: string,
    callOptions?: TransportCallOptions,
  ): Promise<SignatureHistoryEntry[]> {
    const result = await this.#transport.call('getSignaturesForAddress', [key, config], pinned, callOptions);
    const rows = array(result.value);
    if (rows.length > (typeof config.limit === 'number' ? config.limit : 1000)) throw new ProtocolError('Oversized signature history');
    const seen = new Set<string>();
    let previousSlot = Infinity;
    return rows.map(item => {
      const row = object(item);
      const signature = sig(row.signature);
      const slot = natural(row.slot);
      if (seen.has(signature) || slot > previousSlot) throw new ProtocolError('Invalid signature history order');
      if (row.confirmationStatus != null && row.confirmationStatus !== 'finalized'
        && (row.confirmationStatus !== 'confirmed' || config.commitment !== 'confirmed')) {
        throw new ProtocolError('Insufficient history commitment');
      }
      seen.add(signature);
      previousSlot = slot;
      return { signature, slot, err: errorJson(row.err) };
    });
  }
  /** Confirmed/finalized signature history read from two independent endpoints and compared entry by entry. */
  async getSignaturesForAddressVerified(key: Address, o: VerifiedSignatureHistoryOptions = {}): Promise<VerifiedSignatureHistory> {
    address(key);
    const { signal } = o;
    const comm = verifiedCommitment(o.commitment, this.#commitment);
    if (o.limit !== undefined && (!Number.isSafeInteger(o.limit) || o.limit < 1 || o.limit > 1000)) {
      throw new Error('Invalid signature history limit');
    }
    if (o.minContextSlot !== undefined && (!Number.isSafeInteger(o.minContextSlot) || o.minContextSlot < 0)) {
      throw new Error('Invalid minContextSlot');
    }
    const config: Record<string, unknown> = {
      commitment: comm,
      ...(o.limit === undefined ? {} : { limit: o.limit }),
      ...(o.minContextSlot === undefined ? {} : { minContextSlot: o.minContextSlot }),
    };
    const { first, second, a, b } = await this.#pair(endpoint =>
      this.#withSlotBehindRetry(endpoint, o.minContextSlot, signal, callOptions =>
        this.#signaturesForAddress(key, config, endpoint, callOptions),
      ),
    );
    const match = a.length === b.length
      && a.every((entry, i) => entry.signature === b[i]!.signature && entry.slot === b[i]!.slot && entry.err === b[i]!.err);
    return { signatures: match ? a : [], read: { match, endpoints: [first, second] } };
  }
  async #transaction(signature: Sig, comm: 'confirmed' | 'finalized', pinned: string, target?: HistoryBalanceTarget):
    Promise<({ tx: RpcTransaction; balance?: HistoryBalance } & ReturnType<typeof historyContext>) | null> {
    const result = await this.#transport.call('getTransaction', [
      signature,
      { commitment: comm, encoding: 'json', maxSupportedTransactionVersion: 1 },
    ], pinned);
    if (result.value === null) return null;
    const row = object(result.value);
    const slot = natural(row.slot);
    const blockTime = row.blockTime === undefined ? undefined : row.blockTime === null ? null : integer(row.blockTime);
    const txObj = object(row.transaction);
    const msgObj = object(txObj.message);
    const signatures = array(txObj.signatures).map(sig);
    if (signatures[0] !== signature) throw new ProtocolError('History transaction signature mismatch');
    const accountKeys = array(msgObj.accountKeys).map(address);
    const instructions = array(msgObj.instructions).map(compiledInstruction);
    let meta: RpcTransaction['meta'] = null;
    if (row.meta !== null) {
      const metaObj = object(row.meta);
      let loadedAddresses: NonNullable<RpcTransaction['meta']>['loadedAddresses'];
      if (metaObj.loadedAddresses !== undefined && metaObj.loadedAddresses !== null) {
        const loaded = object(metaObj.loadedAddresses);
        loadedAddresses = {
          ...(loaded.writable === undefined ? {} : { writable: array(loaded.writable).map(address) }),
          ...(loaded.readonly === undefined ? {} : { readonly: array(loaded.readonly).map(address) }),
        };
      }
      let innerInstructions: NonNullable<RpcTransaction['meta']>['innerInstructions'];
      if (metaObj.innerInstructions !== undefined && metaObj.innerInstructions !== null) {
        innerInstructions = array(metaObj.innerInstructions).map(group => {
          const g = object(group);
          return { index: natural(g.index), instructions: array(g.instructions).map(compiledInstruction) };
        });
      }
      meta = {
        err: errorJson(metaObj.err),
        ...(loadedAddresses === undefined ? {} : { loadedAddresses }),
        ...(innerInstructions === undefined ? {} : { innerInstructions }),
      };
    }
    const tx: RpcTransaction = {
      slot,
      ...(blockTime === undefined ? {} : { blockTime }),
      meta,
      transaction: { signatures, message: { accountKeys, instructions } },
    };
    const context = historyContext(row.version, msgObj, tx);
    return { tx, ...context, ...(target && { balance: historyBalance(row, tx, context, target) }) };
  }
  /** Explicit finalized inspection compares the complete selected pair, even when the net change would be identical. */
  async getTransactionVerified(signature: Sig, o: TransactionReadOptions & {
    includeStaticHeader: true; commitment: 'finalized'; balanceFor: HistoryBalanceTarget;
  }): Promise<VerifiedTransactionRead & { staticHeader: StaticHistoryHeader | null; balance: HistoryBalance }>;
  /** One confirmed/finalized transaction read from two independent endpoints and compared. */
  async getTransactionVerified(signature: Sig, o: TransactionReadOptions & { includeStaticHeader: true }):
    Promise<VerifiedTransactionRead & { staticHeader: StaticHistoryHeader | null }>;
  async getTransactionVerified(signature: Sig, o?: TransactionReadOptions): Promise<VerifiedTransactionRead>;
  async getTransactionVerified(signature: Sig, o: TransactionReadOptions & {
    includeStaticHeader?: true; balanceFor?: HistoryBalanceTarget;
  } = {}): Promise<VerifiedTransactionRead & { staticHeader?: StaticHistoryHeader | null; balance?: HistoryBalance }> {
    if (!SIG_PATTERN.test(signature)) throw new Error('Invalid signature');
    const { includeStaticHeader, commitment, balanceFor } = o;
    const comm = verifiedCommitment(commitment, this.#commitment);
    const target = balanceFor === undefined ? undefined : balanceTarget(balanceFor);
    if (target && (commitment !== 'finalized' || includeStaticHeader !== true))
      throw new Error('Account history requires finalized inspection');
    const { first, second, a, b } = await this.#pair(endpoint => this.#transaction(signature, comm, endpoint, target));
    const match = a?.context === b?.context && sameTransaction(a?.tx ?? null, b?.tx ?? null)
      && (!target || JSON.stringify(a?.balance) === JSON.stringify(b?.balance));
    return {
      transaction: match && a ? a.tx : null,
      read: { match, endpoints: [first, second] },
      ...(includeStaticHeader ? { staticHeader: match && a ? a.staticHeader : null } : {}),
      ...(target && { balance: match && a?.balance ? a.balance :
        { kind: 'unavailable', reason: match ? 'missing' : 'different' } }),
    };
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
  async #readEndpointHeight(endpoint: string, desired: Commitment): Promise<EndpointHeightReading | null> {
    const cfg = [{ commitment: desired }];
    try {
      const res = await this.#transport.call('getEpochInfo', cfg, endpoint);
      const info = parseEpochInfo(res.value);
      return {
        endpoint,
        blockHeight: info.blockHeight,
        slot: info.absoluteSlot,
        source: 'epochInfo',
        epoch: info.epoch,
        slotIndex: info.slotIndex,
        slotsInEpoch: info.slotsInEpoch,
      };
    } catch (error) {
      // Fall back to getSlot + getBlockHeight only when getEpochInfo is unsupported by the endpoint.
      if (!(error instanceof RpcError) || (error.code !== -32601 && error.code !== -32602)) {
        return null;
      }
    }
    try {
      // Read slot before blockHeight so a buggy endpoint returning the slot cannot slip below a later slot tick.
      const slotRes = await this.#transport.call('getSlot', cfg, endpoint);
      const slot = natural(slotRes.value);
      const heightRes = await this.#transport.call('getBlockHeight', cfg, endpoint);
      const blockHeight = natural(heightRes.value);
      return { endpoint, blockHeight, slot, source: 'blockHeight' };
    } catch {
      return null;
    }
  }
  async #checkBlockhashExpiry(
    lastValidBlockHeight: number,
    desired: Commitment,
    previous?: Map<string, EndpointHeightReading>,
  ): Promise<BlockhashExpiryDecision> {
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      throw new Error('Invalid lastValidBlockHeight');
    }
    const candidates: { endpoint: string; domain: string }[] = [];
    for (const ep of this.#transport.endpoints) {
      try { candidates.push(verificationEndpoint(ep)); }
      catch { /* Non-HTTPS or invalid endpoints cannot corroborate blockhash expiry. */ }
    }
    if (new Set(candidates.map(c => c.domain)).size < 2) {
      return evaluateBlockhashExpiry({ lastValidBlockHeight, first: null, second: null, commitment: desired });
    }
    const firstCandidate = candidates[0]!;
    const secondCandidate = candidates.slice(1).find(c => c.domain !== firstCandidate.domain)!;
    const [r0, r1] = await Promise.all([
      this.#readEndpointHeight(firstCandidate.endpoint, desired),
      this.#readEndpointHeight(secondCandidate.endpoint, desired),
    ]);
    let chosenFirst: { endpoint: string; domain: string; reading: EndpointHeightReading } | null =
      r0 ? { ...firstCandidate, reading: r0 } : null;
    let chosenSecond: { endpoint: string; domain: string; reading: EndpointHeightReading } | null =
      r1 ? { ...secondCandidate, reading: r1 } : null;
    if (!chosenFirst || !chosenSecond) {
      if (!chosenFirst && chosenSecond) {
        chosenFirst = chosenSecond;
        chosenSecond = null;
      }
      const tried = new Set([firstCandidate.endpoint, secondCandidate.endpoint]);
      for (const candidate of candidates) {
        if (tried.has(candidate.endpoint)) continue;
        if (chosenFirst && candidate.domain === chosenFirst.domain) continue;
        const reading = await this.#readEndpointHeight(candidate.endpoint, desired);
        if (!reading) continue;
        if (!chosenFirst) chosenFirst = { ...candidate, reading };
        else { chosenSecond = { ...candidate, reading }; break; }
      }
    }
    const firstReading = chosenFirst?.reading ?? null;
    const secondReading = chosenSecond?.reading ?? null;
    const decision = evaluateBlockhashExpiry({
      lastValidBlockHeight,
      first: firstReading,
      second: secondReading,
      previous: previous ? {
        first: firstReading ? previous.get(firstReading.endpoint) : undefined,
        second: secondReading ? previous.get(secondReading.endpoint) : undefined,
      } : undefined,
      commitment: desired,
    });
    if (previous && (decision.state === 'valid' || decision.state === 'expired') && firstReading && secondReading) {
      previous.set(firstReading.endpoint, firstReading);
      previous.set(secondReading.endpoint, secondReading);
    }
    return decision;
  }
  /** Checks whether `lastValidBlockHeight` has expired across two independent endpoints. */
  async checkBlockhashExpiry(lastValidBlockHeight: number, o: ReadOptions = {}): Promise<BlockhashExpiryDecision> {
    const desired = commitment(o.commitment ?? this.#commitment);
    return this.#checkBlockhashExpiry(lastValidBlockHeight, desired);
  }
  async confirm(signature: Sig, o: ConfirmOptions = {}): Promise<SignatureStatus> {
    const { desired, timeout, interval } = this.#confirmationOptions(o);
    const deadline = Date.now() + timeout;
    let landed = false;
    const previousHeights = new Map<string, EndpointHeightReading>();
    // Polling is read-only and never rebroadcasts or re-signs a transaction.
    while (Date.now() < deadline) {
      const status = (await this.getSignatureStatuses([signature]))[0] ?? null;
      const check = classifyConfirmationStatus({ signature, status, desiredCommitment: desired, everSeen: landed });
      if (check.state === 'failed') throw new Error(`Transaction failed: ${check.err}`);
      if (check.state === 'confirmed') return check.status;
      if (check.state === 'pending') landed = check.landed;
      if (!landed && o.lastValidBlockHeight !== undefined) {
        const expiry = await this.#checkBlockhashExpiry(o.lastValidBlockHeight, desired, previousHeights);
        if (expiry.state === 'expired') {
          // Signature status stays the authority for "landed": recheck history on both endpoints
          // that agreed on the expired height before declaring expiry.
          const rechecked = await Promise.all(
            expiry.endpoints.map(ep => this.#signatureStatuses([signature], ep).then(rows => rows[0] ?? null)),
          );
          const observed = rechecked.find((s): s is SignatureStatus => s !== null && s.err !== null)
            ?? rechecked.find((s): s is SignatureStatus => s !== null && classifyConfirmationStatus({ signature, status: s, desiredCommitment: desired }).state === 'confirmed')
            ?? rechecked.find((s): s is SignatureStatus => s !== null)
            ?? null;
          const recheck = classifyConfirmationStatus({
            signature, status: observed, desiredCommitment: desired,
            blockHeight: expiry.blockHeight, lastValidBlockHeight: o.lastValidBlockHeight, everSeen: landed,
          });
          if (recheck.state === 'failed') throw new Error(`Transaction failed: ${recheck.err}`);
          if (recheck.state === 'confirmed') return recheck.status;
          if (recheck.state === 'expired') {
            throw new TransactionExpiredError({
              signature, lastValidBlockHeight: o.lastValidBlockHeight, blockHeight: expiry.blockHeight, endpoint: expiry.endpoints[0],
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
