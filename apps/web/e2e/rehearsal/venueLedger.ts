/** Static RPC answers for an unsigned production preview. Only Squads proposal creation
 * is simulated in LiteSVM. No venue program runs and no simulated result is committed. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { AccountInfo } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { SQUADS, Svm } from "@opensquadron/testkit";
import { DOVES_PROGRAM_ID, JUPITER_POOL, JUPITER_POOL_CUSTODY_PINS, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import { PHOENIX_CANONICAL_MINT, PHOENIX_MARKETS, PHOENIX_USDC_MINT, PHOENIX_WITHDRAW_QUEUE,
  buildExit, ixToWeb3Instruction, marketsFromChain, phoenixTraderAddress, positions } from "@opensquadron/venue-phoenix";
import { env, makeChainCtx, makeSplTokenAccount, makeTraderAccount, makeWithdrawQueueAccount,
  recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { encodeMultisigAccount } from "../../src/features/hedge/engine/fixture.ts";
import { ledgerData, LEDGER } from "../../src/features/hedge/ledger.ts";

const jupiter = JSON.parse(readFileSync(new URL("../../../../packages/venue-jupiter/src/read/fixtures/mainnet.json", import.meta.url),
  "utf8")) as { accounts: Record<string, AccountInfo> };
const pools = new Set([JUPITER_POOL, ...JUPITER_POOL_CUSTODY_PINS]);
const slot = recordingMeta.rpcSlot;
export const endpoints = ["http://127.0.0.1:58161", "http://localhost:58162"];
export type State = "missing" | "restricted" | "empty" | "funded" | "debt" | "positions";

function wire(row: AccountInfo | null) {
  return row && { lamports: row.lamports, owner: row.owner, executable: false, data: [row.dataB64, "base64"] };
}

export async function venueLedger(state: State) {
  const snapshot = { ...ledgerData().snapshot, transactionIndex: "0", slot };
  const { multisig } = snapshot;
  const vault = snapshot.vaults.find(v => v.index === 0)!.address;
  const member = snapshot.members.find(m => m.initiate)!.key;
  const trader = phoenixTraderAddress(vault, 0, 0);
  const base = makeChainCtx({ vault });
  const markets = await marketsFromChain(base);
  const price = markets.find(m => m.symbol === "SOL")!.mark.value;
  const positionRows = state === "positions" ? [
    { assetId: 0, baseLotPosition: -1n, virtualQuoteLotPosition: 616_600n, cumulativeFundingSnapshot: 51_646n },
    { assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 1_360_000n, cumulativeFundingSnapshot: 0n },
  ] : [];
  const traderAccount = makeTraderAccount({
    address: trader, authority: vault, collateralQuoteLots: state === "empty" ? 0n : state === "debt" ? -1_000_001n : 50_000_000n,
    ...(state === "restricted" ? { flags: 0 } : {}), positions: positionRows,
  });
  const ctx = makeChainCtx({ vault, vaultUsdc: BigInt(LEDGER.usdcRaw), trader: state === "missing" ? null : traderAccount });
  const held = await positions(ctx, vault);
  assert.equal(held.length, positionRows.length);
  const ata = associatedTokenAddress(vault, PHOENIX_USDC_MINT, TOKEN_PROGRAM);
  const intermediate = associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT, TOKEN_PROGRAM);
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  mint[45] = 1;
  const svm = new Svm();
  svm.addProgram(SQUADS.program);
  const [key, bump] = squads.getMultisigPda({ createKey: new PublicKey(snapshot.createKey) });
  assert.equal(key.toBase58(), multisig);
  const [model] = squads.accounts.Multisig.deserialize(Buffer.from(encodeMultisigAccount(snapshot, 0n)));
  const data = squads.accounts.Multisig.fromArgs({ ...model, bump, members: [...model.members].sort((a, b) =>
    Buffer.compare(a.key.toBuffer(), b.key.toBuffer())) }).serialize()[0];
  svm.setAccount(key, { owner: SQUADS.program, lamports: svm.minimumBalanceForRentExemption(data.length), data, executable: false });
  svm.setAccount(new PublicKey(member), { owner: SystemProgram.programId, lamports: 10_000_000_000n, data: Buffer.alloc(0), executable: false });
  const rows = new Map<string, AccountInfo>();
  const store = (address: string, owner: PublicKey, content: Buffer, lamports: string) =>
    rows.set(address, { address, owner: owner.toBase58(), dataB64: content.toString("base64"), lamports, slot, executable: false });
  store(multisig, SQUADS.program, data, svm.getAccount(key)!.lamports.toString());
  store(member, SystemProgram.programId, Buffer.alloc(0), "10000000000");
  store(vault, SystemProgram.programId, Buffer.alloc(0), LEDGER.heldLamports);
  store(PHOENIX_USDC_MINT, new PublicKey(TOKEN_PROGRAM), mint, "1461600");
  for (const row of Object.values(jupiter.accounts)) {
    if (row.owner === DOVES_PROGRAM_ID || (row.owner === JUPITER_PROGRAM_ID && pools.has(row.address))) rows.set(row.address, row);
  }
  const stats = {
    calls: [0, 0], traders: [0, 0], simulations: 0, disagreements: 0, mismatch: false, bookMissing: false,
    noFees: false, finalizedMismatch: false, refused: [] as string[],
    queue: false, orders: false, shortReturn: false, returnProbes: [0, 0], outerFees: [] as string[],
  };
  const account = async (address: string, side: number, finalized = false) => {
    if (stats.bookMissing && address === PHOENIX_MARKETS.SOL) return null;
    if (stats.queue && address === PHOENIX_WITHDRAW_QUEUE) {
      const queue = makeWithdrawQueueAccount();
      const data = Buffer.from(queue.dataB64, "base64");
      data.writeBigUInt64LE(1n, 56);
      return wire({ ...queue, dataB64: data.toString("base64") });
    }
    if (address === trader) {
      stats.traders[side]!++;
      if ((stats.mismatch || (stats.finalizedMismatch && finalized)) && side === 1) { stats.disagreements++; return null; }
      if (stats.orders) {
        const data = Buffer.from(traderAccount.dataB64, "base64");
        data[200] = 1;
        return wire({ ...traderAccount, dataB64: data.toString("base64") });
      }
    }
    return wire(rows.get(address) ?? await ctx.rpc.getAccount(address));
  };
  async function answer(side: number, method: string, params: unknown[]) {
    stats.calls[side]!++;
    const wrap = (value: unknown) => ({ context: { slot }, value });
    switch (method) {
      case "getAccountInfo": return wrap(await account(String(params[0]), side, (params[1] as { commitment?: string })?.commitment === "finalized"));
      case "getMultipleAccounts": return wrap(await Promise.all((params[0] as string[]).map(a =>
        account(a, side, (params[1] as { commitment?: string })?.commitment === "finalized"))));
      case "getTokenAccountsByOwner": return wrap(params[0] === vault && (params[1] as { programId: string }).programId === TOKEN_PROGRAM
        ? [{ pubkey: ata, account: await account(ata, side) }] : []);
      case "getProgramAccounts": return (params[1] as { withContext?: boolean })?.withContext ? wrap([]) : [];
      case "getSlot": return slot;
      case "getEpochInfo": return { absoluteSlot: slot, blockHeight: slot - 100, epoch: Math.floor(slot / 432_000),
        slotIndex: slot % 432_000, slotsInEpoch: 432_000 };
      case "getGenesisHash": return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      case "getLatestBlockhash": return wrap({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: slot + 150 });
      case "getRecentPrioritizationFees": return stats.noFees ? [] : [{ slot, prioritizationFee: 12_000 }];
      case "simulateTransaction": {
        const raw = Buffer.from(String(params[0]), "base64");
        const tx = VersionedTransaction.deserialize(raw);
        const cfg = params[1] as { sigVerify: boolean; replaceRecentBlockhash: boolean; accounts?: { addresses: string[] } };
        assert.equal(cfg.sigVerify, false);
        assert.ok(tx.signatures.every(sig => sig.every(b => b === 0)));
        assert.equal(tx.message.staticAccountKeys[0]!.toBase58(), member);
        if (tx.signatures.length === 2) {
          // No Phoenix program runs. Match the exact pinned vault bytes first,
          // then supply synthetic post-state, separately for the two providers.
          assert.equal(state, "funded");
          assert.equal(cfg.replaceRecentBlockhash, true);
          assert.deepEqual(cfg.accounts?.addresses, [trader, ata, intermediate]);
          const plan = await buildExit(ctx, vault, { ...env, multisig, vault });
          const message = new TransactionMessage({ payerKey: new PublicKey(member),
            recentBlockhash: PublicKey.default.toBase58(),
            instructions: plan.instructions.map(ix => ixToWeb3Instruction(ix)),
          }).compileToV0Message();
          assert.deepEqual(tx.message.serialize(), message.serialize());
          stats.returnProbes[side]!++;
          const returned = stats.shortReturn && side ? 49_999_999n : 50_000_000n;
          return wrap({ err: null, logs: [], accounts: [
            wire(makeTraderAccount({ address: trader, authority: vault, collateralQuoteLots: 0n })),
            wire(makeSplTokenAccount(ata, PHOENIX_USDC_MINT, vault, BigInt(LEDGER.usdcRaw) + returned)),
            wire(makeSplTokenAccount(intermediate, PHOENIX_CANONICAL_MINT, vault, 0n)),
          ] });
        }
        assert.equal(tx.signatures.length, 1);
        assert.equal(svm.inner.getSigverify(), true);
        svm.inner.setSigverify(false);
        try {
          const sim = svm.inner.simulateVersionedTransaction(raw);
          if ("err" in sim) throw new Error(`Unsigned Squads creation simulation failed: ${sim.toString()}`);
          const meta = sim.meta();
          stats.simulations++;
          if (cfg.accounts) {
            assert.deepEqual(cfg.accounts.addresses, [member]);
            assert.equal(cfg.replaceRecentBlockhash, false);
            const payer = sim.postAccounts().find(r => new PublicKey(r.address).toBase58() === member)!.account();
            stats.outerFees.push((10_000_000_000n - payer.lamports()).toString());
            return wrap({ err: null, logs: meta.logs(), unitsConsumed: Number(meta.computeUnitsConsumed()), accounts: [{
              data: [Buffer.from(payer.data()).toString("base64"), "base64"], owner: new PublicKey(payer.owner()).toBase58(),
              executable: payer.executable(), lamports: payer.lamports().toString(),
            }] });
          }
          return wrap({ err: null, logs: meta.logs(), unitsConsumed: Number(meta.computeUnitsConsumed()) });
        } finally { svm.inner.setSigverify(true); }
      }
      default: stats.refused.push(method); throw new Error(`Unexpected method ${method}`);
    }
  }
  const rpc = async (side: number, call: { id: number; method: string; params?: unknown[] }) =>
    ({ id: call.id, jsonrpc: "2.0", result: await answer(side, call.method, call.params ?? []) });
  return { rpc, stats, state, multisig, vault, member, trader, ata, intermediate, held, price, now: recordingMeta.observedAt };
}
