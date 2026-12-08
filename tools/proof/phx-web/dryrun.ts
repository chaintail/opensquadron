/**
 * PHX-WEB read-only mainnet dry run of the planner's Phoenix path. No key is loaded, nothing is
 * signed, nothing is sent: reads, and the Squads builder's own `simulateTransaction` with
 * `sigVerify: false` (packages/squads/src/write/wire.ts), which executes nothing on chain.
 *
 *   node tools/proof/phx-web/dryrun.ts [receipt-dir]
 *
 * For the R1 squadron (proof/gates/x1b.json) the vault's USDC account is replaced, in this process's
 * reads only, by a funded copy (and, for the order-only case, the trader's collateral by the planned
 * collateral), so `prepareHedgeProposal` runs to `verifyPrepared`. Measures the create transaction
 * size of the deposit-only and order-only proposals and whether deposit+open together need a buffer.
 * For the demo squadron it prints the preflight only. Prints one line; the receipt holds the facts.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, HedgeRequest, Rpc } from "@opensquadron/contracts";
import { decodeSquadsAccount, createSquadsWriteBuilders } from "@opensquadron/squads";
import { SolanaRpc, associatedTokenAddress } from "@opensquadron/solana";
import { transactionPda, vaultPda } from "@opensquadron/txcheck";
import {
  PHOENIX_USDC_MINT, buildOpen, decodeSplTokenAccount, decodeTrader, phoenixTraderAddress, quote as phoenixQuote,
} from "@opensquadron/venue-phoenix";
import { createVenueRegistry } from "@opensquadron/venues";
import { venueAdapters } from "../../../apps/web/src/app/venueAdapters.ts";
import { prepareHedgeProposal } from "../../../apps/web/src/features/hedge/engine/build.ts";

const ROOT = new URL("../../../", import.meta.url);
const x1b = JSON.parse(readFileSync(new URL("proof/gates/x1b.json", ROOT), "utf8")) as { rig: Address; multisig: Address; endpoints: [string, string] };
const DEMO_MULTISIG: Address = "GMfYSHQnoznibMDudHHGCu15adbJUYKor2ehjqhfZmcc";
const REQUEST: HedgeRequest = { symbol: "SOL", side: "short", notionalUsd: "6", collateralUsd: "10", maxSlippageBps: 50 };
const started = Date.now();
const rpc = new SolanaRpc([...x1b.endpoints]);
const registry = createVenueRegistry({
  venues: venueAdapters(),
  readGateFile: async (path) => readFile(new URL(path, ROOT), "utf8").catch(() => null),
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Reads with some accounts replaced in this process only. */
function overlay(base: Rpc, replace: Map<Address, AccountInfo>): Rpc {
  const swap = (list: readonly Address[], got: (AccountInfo | null)[]) => got.map((a, i) => replace.get(list[i]!) ?? a);
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "getAccount") return async (a: Address, o?: unknown) => replace.get(a) ?? (await (target as Rpc).getAccount(a, o as never));
      if (prop === "getAccounts") return async (list: Address[], o?: unknown) => swap(list, await (target as Rpc).getAccounts(list, o as never));
      if (prop === "readVerified") {
        return async (list: Address[], o?: unknown) => {
          const r = await (target as Rpc).readVerified(list, o as never);
          const accounts = swap(list, r.accounts);
          return {
            accounts,
            read: { ...r.read, accounts: r.read.accounts.map((x) => {
              const a = replace.get(x.address);
              return a ? { ...x, dataHash: sha(Buffer.from(a.dataB64, "base64")) } : x;
            }) },
          };
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

function withU64(account: AccountInfo, offset: number, value: bigint, signed = false): AccountInfo {
  const buf = Buffer.from(account.dataB64, "base64");
  if (signed) buf.writeBigInt64LE(value, offset); else buf.writeBigUInt64LE(value, offset);
  return { ...account, dataB64: buf.toString("base64") };
}

function fundedUsdc(existing: AccountInfo | null, ata: Address, vault: Address, raw: bigint): AccountInfo {
  if (existing) return withU64(existing, 64, raw);
  const buf = Buffer.alloc(165);
  new PublicKey(PHOENIX_USDC_MINT).toBuffer().copy(buf, 0);
  new PublicKey(vault).toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(raw, 64);
  buf[108] = 1;
  return { address: ata, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", lamports: "2039280", executable: false, dataB64: buf.toString("base64"), slot: 0 };
}

async function preflight(multisig: Address) {
  const vault = vaultPda(multisig, 0);
  const trader = phoenixTraderAddress(vault, 0, 0);
  const usdcAta = associatedTokenAddress(vault, PHOENIX_USDC_MINT);
  const [ms, traderAcc, usdcAcc, vaultAcc] = await rpc.getAccounts([multisig, trader, usdcAta, vault]);
  const state = ms ? decodeSquadsAccount(ms, "Multisig") : null;
  const t = traderAcc ? decodeTrader(traderAcc) : null;
  const usdc = usdcAcc ? decodeSplTokenAccount(usdcAcc) : null;
  const status = await registry.status({ rpc, now: Date.now() }, "phoenix", vault);
  let minLotUsd: string | null = null;
  try {
    const q = await phoenixQuote({ rpc, now: Date.now() }, { ...REQUEST, notionalUsd: "1000", collateralUsd: "1000" });
    minLotUsd = (Number(q.expectedPrice) * 0.01).toFixed(4);
  } catch (e) { minLotUsd = `quote failed: ${(e as Error).message}`; }
  return {
    multisig, vault, traderPda: trader, traderExists: t !== null,
    traderCapabilities: t?.capabilityFlags ?? null, phoenixCollateralUsd: t ? (Number(t.quoteLotCollateral) / 1e6).toFixed(6) : null,
    vaultUsdc: usdc ? (Number(usdc.amount) / 1e6).toFixed(6) : null, usdcAta, vaultSol: vaultAcc ? (Number(vaultAcc.lamports) / 1e9).toFixed(9) : "0",
    oneLotUsd: minLotUsd, members: state?.members.map((m) => m.key.toBase58()) ?? [], transactionIndex: state?.transactionIndex.toString() ?? null,
    status: { ok: status.ok, tradable: status.tradable, closePath: status.closePath, onboarded: status.onboarded ?? null, reasons: status.reasons },
  };
}

async function r1Sizes() {
  const multisig = x1b.multisig;
  const vault = vaultPda(multisig, 0);
  const creator = x1b.rig;
  const usdcAta = associatedTokenAddress(vault, PHOENIX_USDC_MINT);
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  const [usdcAcc, traderAcc] = await rpc.getAccounts([usdcAta, traderPda]);
  if (!traderAcc) throw new Error("R1 trader account is missing");
  const funded = fundedUsdc(usdcAcc, usdcAta, vault, 1_000_000_000n);
  const depositRpc = overlay(rpc, new Map([[usdcAta, funded]]));
  const snapshot = { multisig } as never;
  const now = Date.now();
  const q = await phoenixQuote({ rpc: depositRpc, now }, REQUEST);

  const deposit = await prepareHedgeProposal({ rpc: depositRpc, now, snapshot, quote: q, creator });
  // Trader collateral (i64 at byte 88) at the planned collateral: the open is the order alone.
  const orderRpc = overlay(rpc, new Map([[usdcAta, funded], [traderPda, withU64(traderAcc, 88, 10_000_000n, true)]]));
  const order = await prepareHedgeProposal({ rpc: orderRpc, now, snapshot, quote: q, creator });

  // Deposit and order in one proposal, as the package's buildOpen plans it: does the create fit?
  const ms = decodeSquadsAccount((await rpc.getAccounts([multisig]))[0]!, "Multisig");
  const index = BigInt(ms.transactionIndex.toString()) + 1n;
  const env = { multisig, vault, vaultIndex: 0, transactionIndex: index.toString(), transactionPda: transactionPda(multisig, index), ephemeralSigners: [], timeLockSec: ms.timeLock };
  const combined = await buildOpen({ rpc: depositRpc, now }, q, env);
  const combinedTxs = await createSquadsWriteBuilders(depositRpc, async () => combined).createProposal({ multisig, creator, plan: combined, alsoApprove: true });
  const size = (p: { txB64: string }) => Buffer.from(p.txB64, "base64").length;
  return {
    quote: { sizeBase: q.sizeBase, limitPrice: q.limitPrice, expectedPrice: q.expectedPrice, liquidationPrice: q.liquidationPrice, feeUsd: q.feeUsd },
    depositOnly: { step: deposit.step, createTxBytes: size(deposit.prepared), checked: true, title: deposit.description.title, instructions: deposit.plan.instructions.length },
    orderOnly: { step: order.step, createTxBytes: size(order.prepared), checked: true, title: order.description.title, instructions: order.plan.instructions.length },
    combined: { instructions: combined.instructions.length, transactions: combinedTxs.length, createTxBytes: combinedTxs.length === 1 ? size(combinedTxs[0]!) : null },
  };
}

const receipt: Record<string, unknown> = { format: "opensquadron-phx-web-dryrun-v1", startedAt: new Date(started).toISOString(), endpoints: x1b.endpoints, request: REQUEST };
let pass = true;
try {
  receipt.r1Preflight = await preflight(x1b.multisig);
  receipt.demoPreflight = await preflight(DEMO_MULTISIG);
  receipt.r1 = await r1Sizes();
  const r1 = receipt.r1 as Awaited<ReturnType<typeof r1Sizes>>;
  pass = r1.depositOnly.step === "deposit" && r1.orderOnly.step === "open" && r1.depositOnly.createTxBytes <= 1232 && r1.orderOnly.createTxBytes <= 1232;
} catch (e) {
  pass = false;
  receipt.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}
receipt.durationMs = Date.now() - started;
const dir = process.argv[2] ?? new URL("tools/proof/phx-web/receipts/", ROOT).pathname;
mkdirSync(dir, { recursive: true });
const text = JSON.stringify(receipt, null, 2);
const path = `${dir.replace(/\/$/, "")}/dryrun-${started}.json`;
writeFileSync(path, text + "\n");
const r1 = receipt.r1 as Awaited<ReturnType<typeof r1Sizes>> | undefined;
console.log(`PHX-DRYRUN ${pass ? "PASS" : "FAIL"} deposit=${r1?.depositOnly.createTxBytes ?? "-"}B order=${r1?.orderOnly.createTxBytes ?? "-"}B combined=${r1 ? (r1.combined.transactions === 1 ? `${r1.combined.createTxBytes}B` : `buffered(${r1.combined.transactions}tx)`) : "-"} duration=${receipt.durationMs}ms receipt=${path} sha=${sha(Buffer.from(text + "\n")).slice(0, 12)}`);
if (!pass) process.exitCode = 1;
