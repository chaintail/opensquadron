/** A Jupiter instruction is safe to word as one swap only after verifying its entire stored message. */
import type { AccountInfo, Address, AssetRef, Ix, OuterPrelude } from "@opensquadron/contracts";
import { buildSimulationEnvelope } from "@opensquadron/decode";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { JUPITER_AGGREGATOR_PROGRAM_ID, SYSTEM_PROGRAM_ID, parseSwapGate, verifyVaultSwap } from "@opensquadron/swap";
import type { SwapAction } from "@opensquadron/swap";
import { proposalPda, sha256Hex, vaultPda } from "@opensquadron/txcheck";
import evidence from "../../../../../proof/gates/s1.json" with { type: "json" };
import { tokenMetadata } from "../../data/live/metadata.ts";
import { bytes, verifiedRpc } from "../../data/live/verified.ts";
import { SOL, unit } from "../swap/model.ts";
import type { SwapPolicySubject } from "../swap/policy.ts";
import { verifyEffects } from "../swap/vault.ts";
import type { PayloadDecoder } from "./engine.ts";
import { isEndpointDisagreement } from "./engine.ts";

export interface StoredSwap extends SwapPolicySubject {
  action: SwapAction;
  digest: string;
  slot: number;
  /** Simulate the vault's exact compact payload unsigned, with the actual member as outer payer. */
  simulate(member: Address): Promise<void>;
}

const GATE = parseSwapGate(evidence);
export const swapPrelude = (): OuterPrelude => ({
  instructions: [], lookupTables: [], computeUnitLimit: 1_400_000, heapBytes: 262_144,
});
export const isJupiterSwap = (ix: Ix) => ix.programId === JUPITER_AGGREGATOR_PROGRAM_ID;
const UNSAFE = "The swap does not match the stored vault message.";
const FAILED = "Simulation failed. The vault balances do not match this swap.";

/** No standalone transfer, extra signer, spare index, or duplicate account can hide in a swap. */
export async function decodeStoredSwap(
  tx: Extract<Parameters<PayloadDecoder>[0], { kind: "vault" }>,
  tables: Parameters<PayloadDecoder>[1],
  context: Parameters<PayloadDecoder>[2],
  instructions: Ix[],
): Promise<Awaited<ReturnType<PayloadDecoder>>> {
  try {
    const { snapshot, rpc, minContextSlot, endpoints } = context;
    const { message, multisig, vaultIndex } = tx;
    const vault = vaultPda(multisig, vaultIndex);
    const lookups = message.addressTableLookups;
    const tableKeys = lookups.map(t => t.accountKey);
    const keys = new Set(instructions.flatMap(ix => [ix.programId, ...ix.keys.map(k => k.pubkey)]));
    const lookupCount = lookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0);
    const firstReadOnly = message.numWritableNonSigners + 1;
    // Squads also resolves invoked program IDs from the read-only suffix of its inner lookups.
    const firstReadOnlyLookup = message.accountKeys.length + lookups.reduce((n, l) => n + l.writableIndexes.length, 0);
    if (multisig !== snapshot.multisig || tx.ephemeralSigners !== 0 || message.numSigners !== 1 ||
        message.numWritableSigners !== 1 || message.accountKeys[0] !== vault ||
        message.instructions.some(ix => ix.programIdIndex < firstReadOnly ||
          ix.programIdIndex >= message.accountKeys.length && ix.programIdIndex < firstReadOnlyLookup) ||
        keys.size !== message.accountKeys.length + lookupCount || keys.size > 90 ||
        tableKeys.length !== new Set(tableKeys).size || lookups.some(l => !l.writableIndexes.length && !l.readonlyIndexes.length) ||
        [multisig, tx.creator, context.transaction.address, proposalPda(multisig, tx.index), ...tableKeys].some(k => keys.has(k))) {
      throw new Error(UNSAFE);
    }
    const reads = verifiedRpc(rpc, new AbortController().signal);
    const metadata = await tokenMetadata(reads, instructions, minContextSlot);
    // Legacy route messages can omit the sell mint. Include the paired SPL lookup.
    const addresses = [...new Set([...keys, ...(metadata.assets?.keys() ?? [])])];
    const { accounts, read } = await reads.readVerified(addresses, { minContextSlot });
    if (endpoints && endpoints.join("\n") !== read.endpoints.join("\n")) {
      throw new Error("Swap verification endpoints did not match");
    }
    const slot = Math.max(minContextSlot, ...read.accounts.map(a => a.slot));
    const state = new Map(addresses.map((k, i) => [k, accounts[i]!]));
    const { swap, labels, programs, sellNative, buyNative } = verifyVaultSwap({
      instructions, compiled: true, policy: GATE, vault, state, context: metadata,
    });
    const native = state.get(vault);
    if (!native || native.owner !== SYSTEM_PROGRAM_ID || native.executable || native.dataB64 ||
        sellNative && BigInt(native.lamports) < BigInt(swap.inAmountRaw)) throw new Error(UNSAFE);
    const side = (address: Address, asset: AssetRef, isSol: boolean) => {
      const account = state.get(address)!;
      const mint = state.get(asset.mint);
      if (!mint || bytes(mint.dataB64)[44] !== asset.decimals) throw new Error(UNSAFE);
      const raw = account && bytes(account.dataB64);
      const amount = raw ? new DataView(raw.buffer, raw.byteOffset).getBigUint64(64, true) : 0n;
      const named = isSol ? SOL : { ...asset, symbol: unit(asset) };
      return { address, amount, asset: named, account, program: TOKEN_PROGRAM };
    };
    const sell = side(swap.sourceAccount, swap.action.sell, sellNative);
    const buy = side(swap.destAccount, swap.action.buy, buyNative);
    const action: SwapAction = { ...swap.action, sell: sell.asset, buy: buy.asset, route: "Jupiter via " + labels.join(" → ") };
    // Pool prices are allowed to move within the frozen floor. Vault accounts, roster, instructions
    // and the addresses resolved by the transaction's tables must still be the ones reviewed.
    const pin = (a: AccountInfo | null | undefined) => a && [a.address, a.owner, a.lamports, a.executable, a.dataB64];
    const digest = sha256Hex(new TextEncoder().encode(JSON.stringify([
      read.endpoints, snapshot.members, snapshot.transactionIndex, snapshot.staleTransactionIndex,
      instructions, [native, sell.account, buy.account, state.get(swap.sourceMint), state.get(swap.destMint)].map(pin),
    ])));
    const stored: StoredSwap = {
      action, digest, slot, snapshot, input: { multisig }, built: { plan: { instructions }, dexProgramIds: programs },
      async simulate(member) {
        if (keys.has(member) || tableKeys.includes(member)) throw new Error(UNSAFE);
        const { blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" });
        const envelope = buildSimulationEnvelope({
          vault, feePayer: member, message: tx.payload, encoding: "compact", lookupTables: tables, blockhash,
          prelude: { ...swapPrelude(), lookupTables: tableKeys },
        });
        const requested = [vault, sell.address, buy.address];
        const result = await rpc.simulate(envelope, {
          sigVerify: false, replaceRecentBlockhash: true, accounts: requested, commitment: "confirmed",
        });
        const post = result.accounts;
        if (result.err !== null || !post || post.length !== requested.length || !Number.isSafeInteger(result.slot) ||
            result.slot < slot || post.some((a, i) => a && (a.slot !== result.slot || a.address !== requested[i]))) throw new Error(FAILED);
        verifyEffects({ native, sell, buy }, post, {
          raw: swap.inAmountRaw, quoted: swap.quotedOutAmountRaw, minimum: swap.minBuyAmountRaw,
          closesWrappedSol: sellNative || buyNative,
        });
      },
    };
    return { actions: [action], flags: [], swap: stored };
  } catch (error) {
    if (isEndpointDisagreement(error)) throw error;
    // Keep raw bytes for inspection and allow reject/cancel. Unknown blocks all positive actions.
    return {
      actions: instructions.map(ix => ({
        kind: "unknown", programId: ix.programId, accounts: ix.keys,
        dataHex: [...bytes(ix.dataB64)].map(b => b.toString(16).padStart(2, "0")).join(""),
      })),
      flags: [{ code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { reason: UNSAFE } }],
    };
  }
}
