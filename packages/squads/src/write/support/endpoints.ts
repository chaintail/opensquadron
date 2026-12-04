/** Test-only: the real `SolanaRpc` over two loopback-free JSON-RPC endpoints served by one local chain. */
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { SolanaRpc } from '@opensquadron/solana';
import type { Svm } from '@opensquadron/testkit';

export const FIRST = 'https://rpc-first.example/';
export const SECOND = 'https://rpc-second.example/';

type Raw = { owner: string; lamports: bigint; executable: boolean; data: Buffer } | null;
export interface PairOptions {
  /** Endpoint SECOND serves a chain this many slots and seconds ahead of FIRST, as two honest providers do. */
  secondAhead?: { slots: number; seconds: number };
  /** Replaces what one endpoint returns for one address. */
  override?: (endpoint: string, address: string, raw: Raw) => Raw;
  /** Optional micro-lamports/CU fee returned by `getRecentPrioritizationFees` per endpoint. */
  priorityFee?: (endpoint: string) => bigint;
}

export function pairedRpc(svm: Svm, o: PairOptions = {}): SolanaRpc {
  const ahead = (endpoint: string) => endpoint === SECOND ? o.secondAhead ?? { slots: 0, seconds: 0 } : { slots: 0, seconds: 0 };
  const slotOf = (endpoint: string) => Number(svm.getClock().slot) + ahead(endpoint).slots;
  const read = (endpoint: string, address: string): Raw => {
    const a = svm.getAccount(new PublicKey(address));
    let raw: Raw = a ? { owner: a.owner.toBase58(), lamports: BigInt(a.lamports), executable: a.executable, data: Buffer.from(a.data) } : null;
    if (raw && address === SYSVAR_CLOCK_PUBKEY.toBase58()) {
      const data = Buffer.from(raw.data), shift = ahead(endpoint);
      data.writeBigUInt64LE(data.readBigUInt64LE(0) + BigInt(shift.slots), 0);
      data.writeBigInt64LE(data.readBigInt64LE(32) + BigInt(shift.seconds), 32);
      raw = { ...raw, data };
    }
    return o.override ? o.override(endpoint, address, raw) : raw;
  };
  const json = (raw: Raw) => raw && { owner: raw.owner, lamports: Number(raw.lamports), executable: raw.executable, rentEpoch: 0,
    data: [raw.data.toString('base64'), 'base64'] };
  const handle = (endpoint: string, method: string, params: unknown[]): unknown => {
    const context = { slot: slotOf(endpoint) };
    if (method === 'getMultipleAccounts') return { context, value: (params[0] as string[]).map(a => json(read(endpoint, a))) };
    if (method === 'getLatestBlockhash') return { context, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999 } };
    if (method === 'getRecentPrioritizationFees') {
      const fee = o.priorityFee ? o.priorityFee(endpoint) : 0n;
      return [{ slot: context.slot, prioritizationFee: fee.toString() }];
    }
    if (method === 'simulateTransaction') {
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(params[0] as string, 'base64'));
        const meta = result.meta();
        return { context, value: { err: 'err' in result ? { InstructionError: [0, result.toString()] } : null, logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()) } };
      } finally { svm.inner.setSigverify(true); }
    }
    throw new Error(`Unexpected RPC method ${method}`);
  };
  const fetcher: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const reply = (r: { id: number; method: string; params: unknown[] }) => ({ jsonrpc: '2.0', id: r.id, result: handle(endpoint, r.method, r.params) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), { status: 200 });
  };
  return new SolanaRpc([FIRST, SECOND], { fetch: fetcher, retries: 0, retryDelayMs: 0 });
}
