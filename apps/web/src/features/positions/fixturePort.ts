/**
 * Development builds only: the close source for the local data set. route.tsx loads this module
 * behind `import.meta.env.DEV`, so a release bundle never contains it.
 *
 * The real Jupiter builder and decoder run unchanged. What is local is the RPC: it answers the
 * builder's two-endpoint read with Jupiter account bytes laid out from the position the screen shows
 * (owner, pool, custody, collateral, side, size) and the pinned custody mints. It cannot sign or send.
 */
import "./nodeGlobals.ts";
import type { AccountInfo, Address, Ctx, PerpPosition, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import { JUPITER_CUSTODIES, JUPITER_POOL, JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { PublicKey } from "@solana/web3.js";
import { buildCloseDraft, CloseError } from "./close.ts";
import type { ClosePort, ClosePortDeps } from "./close.ts";

/** Anchor account discriminators (first 8 bytes of sha256("account:<Name>")) of the pinned program. */
const POSITION_DISC = [170, 188, 143, 228, 122, 64, 247, 208];
const CUSTODY_DISC = [1, 184, 48, 81, 93, 131, 63, 145];
const MINTS: Record<string, { mint: Address; decimals: number }> = {
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  SOL: { mint: "So11111111111111111111111111111111111111112", decimals: 9 },
  BTC: { mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", decimals: 8 },
  ETH: { mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", decimals: 8 },
};
const SLOT = 381245117;

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function put(buf: Uint8Array, at: number, address: Address): void {
  buf.set(new PublicKey(address).toBytes(), at);
}
function u64le(buf: Uint8Array, at: number, v: bigint): void {
  new DataView(buf.buffer).setBigUint64(at, v, true);
}
/** USD with six decimals, as the program stores it. */
function usd6(v: string): bigint {
  const [w = "0", f = ""] = v.replace(/^-/, "").split(".");
  return BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6));
}

function custodyAccount(address: Address, symbol: string): AccountInfo {
  const m = MINTS[symbol];
  if (!m) throw new Error(`No mint for ${symbol}`);
  const b = new Uint8Array(106);
  b.set(CUSTODY_DISC, 0);
  put(b, 8, JUPITER_POOL);
  put(b, 40, m.mint);
  b[104] = m.decimals;
  return { address, owner: JUPITER_PROGRAM_ID, dataB64: b64(b), executable: false, lamports: "1000000", slot: SLOT };
}

function positionAccount(p: PerpPosition): AccountInfo {
  const custody = JUPITER_CUSTODIES[p.symbol as "SOL" | "BTC" | "ETH"];
  if (!custody) throw new Error(`No custody for ${p.symbol}`);
  const b = new Uint8Array(210);
  b.set(POSITION_DISC, 0);
  put(b, 8, p.owner);
  put(b, 40, JUPITER_POOL);
  put(b, 72, custody);
  put(b, 104, p.side === "short" ? JUPITER_CUSTODIES.USDC : custody);
  b[152] = p.side === "long" ? 1 : 2;
  u64le(b, 153, usd6(p.entryPrice));
  u64le(b, 161, usd6(p.notionalUsd));
  u64le(b, 169, usd6(p.collateralUsd));
  const keys = [p.owner, JUPITER_POOL, custody, p.side === "short" ? JUPITER_CUSTODIES.USDC : custody];
  b[209] = PublicKey.findProgramAddressSync([
    new TextEncoder().encode("position"), ...keys.map(k => new PublicKey(k).toBytes()), b.slice(152, 153),
  ], new PublicKey(JUPITER_PROGRAM_ID))[1];
  return { address: p.account, owner: JUPITER_PROGRAM_ID, dataB64: b64(b), executable: false, lamports: "1000000", slot: SLOT };
}

function localRpc(accounts: AccountInfo[]): Rpc {
  const store = new Map(accounts.map((a) => [a.address, a]));
  const refuse = async (): Promise<never> => {
    throw new Error("The local data set has no network");
  };
  return {
    endpoint: "local:a",
    getAccount: async (a) => store.get(a) ?? null,
    getAccounts: async (list) => list.map((a) => store.get(a) ?? null),
    readVerified: async (list) => ({
      accounts: list.map((a) => store.get(a) ?? null),
      read: { accounts: list.filter((a) => store.has(a)).map((address) => ({ address, dataHash: "", slot: SLOT })), endpoints: ["local:a", "local:b"], match: true },
    }),
    getProgramAccounts: refuse,
    getLatestBlockhash: refuse,
    simulate: refuse,
    send: refuse,
    getSignatureStatuses: refuse,
  };
}

/** The builder's world for one position: its account and the pinned custodies. */
export function localRpcFor(position: PerpPosition): Rpc {
  return localRpc([positionAccount(position), ...Object.entries(JUPITER_CUSTODIES).filter(([s]) => s !== "USDT").map(([s, a]) => custodyAccount(a, s))]);
}

/** Only the isolated Playwright harness installs the in-process bank. */
let testSource: ((deps: ClosePortDeps) => ClosePort) | undefined;
export function installCloseTestSource(make: (deps: ClosePortDeps) => ClosePort) {
  testSource = make;
}

export function createClosePort(_deps: ClosePortDeps): ClosePort {
  if (testSource) return testSource(_deps);
  return {
    venues: ["jupiter"],
    async build(position: PerpPosition, snapshot: SquadronSnapshot, maxSlippageBps?: number) {
      const ctx: Ctx = { rpc: localRpcFor(position), now: Date.now() };
      return buildCloseDraft({ position, snapshot, ctx, ...(maxSlippageBps === undefined ? {} : { maxSlippageBps }), venue: { id: "jupiter", programId: JUPITER_PROGRAM_ID, buildClose, decode } });
    },
    async submit() {
      // The browser check steers how the close stops, to render each stop the sheet can show.
      const steer = (globalThis as { __s19Close?: string }).__s19Close;
      if (steer === "endpoints") throw new CloseError({ kind: "endpoints" });
      if (steer === "refused") throw new CloseError({ kind: "refused", message: TX_REFUSAL_MESSAGES.wrongTransactionIndex });
      throw new CloseError({ kind: "error", message: "The local data set cannot sign." });
    },
  };
}
