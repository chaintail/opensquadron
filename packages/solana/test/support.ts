import { PublicKey } from '@solana/web3.js';
import { SolanaRpc } from '../src/index.ts';
export const A = new PublicKey(new Uint8Array(32).fill(1)).toBase58();
export const B = new PublicKey(new Uint8Array(32).fill(2)).toBase58();
export const MINT = new PublicKey(new Uint8Array(32).fill(3)).toBase58();
export const SYS = '11111111111111111111111111111111';
export const SIG = '1'.repeat(64);
export const ENDPOINTS = ['https://one.example/', 'https://two.example/'];
export type Request = { jsonrpc: string; id: number; method: string; params: any[] };
export type Call = Request & { endpoint: string };
export const rawAccount = (data = 'AQID', extra: Record<string, unknown> = {}) => ({
  data: [data, 'base64'], owner: SYS, executable: false, lamports: 18446744073709551615n, rentEpoch: 0, ...extra,
});
export const withContext = (value: unknown, slot = 100) => ({ context: { slot }, value });
export const epochInfo = (blockHeight: number, absoluteSlot = blockHeight + 200) => ({
  absoluteSlot,
  blockHeight,
  epoch: Math.floor(absoluteSlot / 432_000),
  slotIndex: absoluteSlot % 432_000,
  slotsInEpoch: 432_000,
  transactionCount: 1_000_000n,
});
export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? `__integer:${item}` : item).replace(/"__integer:(-?\d+)"/g, '$1');
}
export function fixture(handler: (call: Call) => unknown | Promise<unknown>, options: ConstructorParameters<typeof SolanaRpc>[1] = {}, endpoints = ENDPOINTS) {
  const calls: Call[] = [];
  const batches: number[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Request | Request[];
    const requests = Array.isArray(body) ? body : [body];
    batches.push(requests.length);
    const replies = await Promise.all(requests.map(async request => {
      const call = { ...request, endpoint: String(input) };
      calls.push(call);
      const value = await handler(call);
      if (value instanceof Response) return value;
      return { jsonrpc: '2.0', id: request.id, result: value };
    }));
    if (replies[0] instanceof Response) return replies[0];
    // A real batch is free to respond out of order.
    return new Response(encode(Array.isArray(body) ? replies.reverse() : replies[0]), { status: 200 });
  };
  return { rpc: new SolanaRpc(endpoints, { retries: 0, retryDelayMs: 0, ...options, fetch: options.fetch ?? fetcher }), calls, batches };
}
export function tokenData(mint: string, owner: string, amount: bigint, extended = false): string {
  const data = Buffer.alloc(extended ? 170 : 165);
  data.set(new PublicKey(mint).toBytes(), 0);
  data.set(new PublicKey(owner).toBytes(), 32);
  data.writeBigUInt64LE(amount, 64);
  data[108] = 1;
  if (extended) data[165] = 2;
  return data.toString('base64');
}
