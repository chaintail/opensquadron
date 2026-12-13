/** Deterministic paired-RPC state for the recorded pool layouts. Dynamic tick-array
 * addresses are independently derived from synthetic indices in this local bank. */
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import type { Address } from "@opensquadron/contracts";

export function poolState(accounts: { pubkey: string }[], routed: boolean, reverse: boolean) {
  const map = new Map<Address, { owner: Address; data: Uint8Array }>();
  const key = (i: number) => accounts[i]!.pubkey;
  const store = (i: number, owner: Address, length: number) => {
    const data = new Uint8Array(length);
    map.set(key(i), { owner, data });
    return data;
  };
  function token(i: number, mint: Address, owner: Address) {
    const data = store(i, TOKEN_PROGRAM, 165);
    data.set(new PublicKey(mint).toBytes());
    data.set(new PublicKey(owner).toBytes(), 32);
    data[108] = 1;
  }
  if (routed || accounts.length === 31 || accounts.length === 25) {
    for (const start of routed ? [12, 33] : [10]) {
      const program = key(start);
      const pool = key(start + 3);
      const from = routed && start === 33 ? key(25) : reverse ? WSOL_MINT : USDC_MINT;
      const to = routed && start === 12 ? key(25) : reverse ? USDC_MINT : WSOL_MINT;
      const data = store(start + 3, program, 240);
      data.set(new PublicKey(key(start + 8)).toBytes(), 201);
      store(start + 2, program, 32);
      store(start + 8, program, 32);
      if (routed) {
        token(start + 4, from, key(0));
        token(start + 5, to, key(0));
      }
      token(start + 6, from, pool);
      token(start + 7, to, pool);
      const ticks = start === 12 || accounts.length === 31 ? [15, 16, 17] : [10, 12, 13];
      ticks.forEach((offset, i) => {
        const index = (i - 1) * 600;
        const seed = new Uint8Array(4);
        new DataView(seed.buffer).setInt32(0, index);
        accounts[start + offset]!.pubkey = PublicKey.findProgramAddressSync([
          new TextEncoder().encode("tick_array"), new PublicKey(pool).toBytes(), seed,
        ], new PublicKey(program))[0].toBase58();
        const tick = store(start + offset, program, 48);
        tick.set(new PublicKey(pool).toBytes(), 8);
        new DataView(tick.buffer).setInt32(40, index, true);
      });
    }
  } else {
    const input = reverse ? WSOL_MINT : USDC_MINT;
    store(12, key(10), 80);
    token(14, input, key(11));
    token(15, reverse ? USDC_MINT : WSOL_MINT, key(11));
    token(19, input, key(11));
    token(20, input, key(11));
  }
  return map;
}
