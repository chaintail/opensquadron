/**
 * Development builds only: the offline chain and venue the planner runs against with the fixture
 * data provider. `engine/index.ts` loads this module behind `import.meta.env.DEV`, so a release bundle
 * never contains it.
 *
 * - The chain holds one Squads multisig account, encoded from the snapshot the screen read. Both
 *   endpoints of `readVerified` return the same bytes; a send of `vault_transaction_create` moves the
 *   index on, so the next proposal takes the next index.
 * - Simulation always succeeds and reports a fixed compute figure: the fixture chain has no programs.
 * - Quotes follow the venue's request rules on the market reading (and refuse a stale one): the fee at the market's basis
 *   points, the limit price inside the slippage band (rounded toward the mark), and the liquidation price where the margin left
 *   after the open and close fees and the maintenance share (notional over maximum leverage) is used up.
 */
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type {
  AccountInfo, Address, Exact, HedgeRequest, PerpMarket, PerpQuote, Rpc, SignatureStatus, SquadronSnapshot,
} from "@opensquadron/contracts";
import { add, divide, multiply, subtract } from "@opensquadron/risk";
import { SQUADS_PROGRAM_ID, sha256Hex, squadsInstructionName } from "@opensquadron/txcheck";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { LEDGER } from "../ledger.ts";
import { FIXTURE_USDC } from "../../../data/fixture/data.ts";
import type { HedgeEngine } from "./types.ts";

const FIXTURE_ENDPOINTS: [string, string] = ["https://fixture-a.invalid", "https://fixture-b.invalid"];
const UNITS_CONSUMED = 52_000;

function hexBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function textBytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

function u64le(value: bigint): number[] {
  const out: number[] = [];
  for (let i = 0; i < 8; i++) out.push(Number((value >> BigInt(8 * i)) & 0xffn));
  return out;
}

/** The Squads v4 `Multisig` account for a snapshot, at a given transaction index. */
export function encodeMultisigAccount(s: SquadronSnapshot, transactionIndex: bigint): Uint8Array {
  const key = (a: Address) => [...new PublicKey(a).toBytes()];
  const bytes: number[] = [
    ...hexBytes(sha256Hex(textBytes("account:Multisig")).slice(0, 16)),
    ...key(s.createKey),
    ...key(s.configAuthority ?? PublicKey.default.toBase58()),
    s.threshold & 0xff, (s.threshold >> 8) & 0xff,
    ...[0, 1, 2, 3].map((i) => (s.timeLockSec >>> (8 * i)) & 0xff),
    ...u64le(transactionIndex),
    ...u64le(BigInt(s.staleTransactionIndex)),
    ...(s.rentCollector ? [1, ...key(s.rentCollector)] : [0]),
    255,
    ...[0, 1, 2, 3].map((i) => (s.members.length >>> (8 * i)) & 0xff),
  ];
  for (const m of s.members) bytes.push(...key(m.key), (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0));
  return Uint8Array.from(bytes);
}

export interface FixtureChain extends Rpc {
  /** Transactions sent, as base64, in order. */
  readonly sent: string[];
  transactionIndex(): bigint;
}

/** How checks and renders steer the fixture chain, through `globalThis.__s20FixtureChain`. */
export interface FixtureSteering {
  /** The multisig index moves on between the planner's read and the proposal build. */
  raceIndex?: boolean;
  accounts?: Record<Address, AccountInfo | null>;
  disagree?: boolean;
  quotes?: string[];
  reads?: Address[][];
}

function steering(): FixtureSteering {
  return (globalThis as { __s20FixtureChain?: FixtureSteering }).__s20FixtureChain ?? {};
}

export function createFixtureChain(snapshot: SquadronSnapshot): FixtureChain {
  let index = BigInt(snapshot.transactionIndex);
  let multisigReads = 0;
  const sent: string[] = [];
  const statuses = new Map<string, SignatureStatus>();
  const slot = () => snapshot.slot + sent.length;
  const multisigAccount = (): AccountInfo => ({
    address: snapshot.multisig, owner: SQUADS_PROGRAM_ID, lamports: "5000000", executable: false,
    dataB64: base64(encodeMultisigAccount(snapshot, index)), slot: slot(),
  });
  const vault = snapshot.vaults.find(v => v.index === 0)?.address;
  const ata = vault && associatedTokenAddress(vault, FIXTURE_USDC, TOKEN_PROGRAM);
  const accounts = (addresses: Address[]) => addresses.map((a): AccountInfo | null => {
    const supplied = steering().accounts;
    if (supplied && Object.hasOwn(supplied, a)) return supplied[a] ?? null;
    if (a === snapshot.multisig) return multisigAccount();
    if (a === vault) return { address: a, owner: PublicKey.default.toBase58(), lamports: LEDGER.heldLamports, executable: false, dataB64: "", slot: slot() };
    if (vault && a === ata) {
      const data = new Uint8Array(165);
      data.set(new PublicKey(FIXTURE_USDC).toBytes());
      data.set(new PublicKey(vault).toBytes(), 32);
      new DataView(data.buffer).setBigUint64(64, BigInt(LEDGER.usdcRaw), true);
      data[108] = 1;
      return { address: a, owner: TOKEN_PROGRAM, lamports: "2039280", executable: false, dataB64: base64(data), slot: slot() };
    }
    return null;
  });
  const refuse = async (): Promise<never> => { throw new Error("The fixture chain has no program accounts"); };
  return {
    endpoint: FIXTURE_ENDPOINTS[0],
    sent,
    transactionIndex: () => index,
    getAccount: async (a) => accounts([a])[0] ?? null,
    getAccounts: async (as) => accounts(as),
    readVerified: async (as) => {
      steering().reads?.push([...as]);
      // Steered by checks and renders: another proposal lands right after the planner's own read.
      if (as.includes(snapshot.multisig) && ++multisigReads === 2 && steering().raceIndex) index += 1n;
      const list = accounts(as);
      return {
        accounts: list,
        read: {
          accounts: list.map((a, i) => ({
            address: as[i]!, slot: a?.slot ?? slot(),
            dataHash: sha256Hex(a ? Uint8Array.of(1, ...fromBase64(a.dataB64)) : Uint8Array.of(0)),
          })),
          endpoints: FIXTURE_ENDPOINTS, match: !steering().disagree,
        },
      };
    },
    getProgramAccounts: refuse,
    getLatestBlockhash: async () => ({
      blockhash: new PublicKey(hexBytes(sha256Hex(textBytes(`fixture blockhash ${sent.length}`)))).toBase58(),
      lastValidBlockHeight: snapshot.slot + 150, slot: slot(),
    }),
    simulate: async () => ({ err: null, logs: [], unitsConsumed: UNITS_CONSUMED, slot: slot() }),
    send: async (txB64) => {
      const tx = VersionedTransaction.deserialize(fromBase64(txB64));
      const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
      const creates = tx.message.compiledInstructions.some((ix) =>
        keys[ix.programIdIndex] === SQUADS_PROGRAM_ID && squadsInstructionName(Uint8Array.from(ix.data)) === "vault_transaction_create");
      sent.push(txB64);
      if (creates) index += 1n;
      const signature = base58(tx.signatures[0]!);
      statuses.set(signature, { signature, slot: slot(), confirmationStatus: "confirmed", err: null });
      return signature;
    },
    getSignatureStatuses: async (sigs) => sigs.map((s) => statuses.get(s) ?? null),
  };
}

/** A quote by the venue's request rules on the market reading (see the header). */
export function fixtureQuote(request: HedgeRequest, market: PerpMarket, now: number): PerpQuote {
  if (request.side !== "short") throw new Error("The planner opens shorts only");
  // As the venue does: no quote on a stale oracle price.
  if (market.mark.stale) throw new Error("Oracle price is stale");
  const entry = market.mark.value;
  const notional = request.notionalUsd;
  const feeUsd = divide(multiply(notional, String(market.feeBps)), "10000", { places: 6, rounding: "ceil" });
  // Inside the band, as the venue rounds it and its builder checks it.
  const limitPrice = divide(multiply(entry, String(10000 - request.maxSlippageBps)), "10000", { places: 6, rounding: "ceil" });
  const sizeBase = divide(notional, entry, { places: 18, rounding: "floor" });
  const maintenance = divide(notional, market.maxLeverage, { places: 6, rounding: "ceil" });
  const margin = subtract(subtract(subtract(request.collateralUsd, feeUsd), feeUsd), maintenance);
  const liquidationPrice = add(entry, divide(margin, sizeBase, { places: 6, rounding: "floor" }));
  return {
    venue: market.venue, request, sizeBase, expectedPrice: entry, limitPrice, feeUsd,
    carryAprPct: market.carryAprPct.value, liquidationPrice, warnings: [], observedAt: now,
  };
}

/** One chain per squadron, kept for the page's life so the index moves on after each create. */
const chains = new Map<Address, FixtureChain>();

export function createFixtureEngine(snapshot: SquadronSnapshot): HedgeEngine {
  let chain = chains.get(snapshot.multisig);
  if (!chain) {
    chain = createFixtureChain(snapshot);
    chains.set(snapshot.multisig, chain);
  }
  const c = chain;
  return {
    quote: async (request, market) => {
      steering().quotes?.push(market.venue);
      return fixtureQuote(request, market, Date.now());
    },
    rpc: () => c,
    registration: async vault => (await import("./funding.ts")).previewFunding(c, vault),
    now: () => Date.now(),
    confirmPollMs: 0,
  };
}


