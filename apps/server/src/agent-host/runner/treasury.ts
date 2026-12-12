/**
 * Chain treasury source, swap planner and venue wiring for the server agent host.
 *
 * Vault balances carry raw amounts only; `@opensquadron/agent` values every holding exclusively from
 * CoinGecko readings and refuses to propose when CoinGecko is unavailable.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type {
  Address, Ctx, PerpsVenue, RpcClient, SquadronSnapshot, ValuedBalance,
} from "@opensquadron/contracts";
import type { SwapPlanner, TreasurySource } from "@opensquadron/agent";
import { keylessAsset } from "@opensquadron/market";
import { checkedTreasuryTime } from "@opensquadron/risk";
import { loadSquadron } from "@opensquadron/squads";
import { createSwapPlanner } from "@opensquadron/swap";
import {
  buildClose, buildOpen, buildOuterPrelude, createJupiterReader, decode, explainError, settlement,
} from "@opensquadron/venue-jupiter";
import { createVenueRegistry, type RegisteredVenue } from "@opensquadron/venues";

const DEFAULT_SWAP_GATE_PATH = fileURLToPath(new URL("../../../../../proof/gates/s1.json", import.meta.url));
const DEFAULT_GATES_DIR = fileURLToPath(new URL("../../../../../proof/gates/", import.meta.url));

export interface ChainTreasurySourceOptions {
  vaultIndexes?: number[];
  agentKeyFor?: (multisig: Address) => Address | undefined;
  venues?: readonly Pick<RegisteredVenue, "positions" | "positionsWithEvidence">[];
  now?: () => number;
}

/**
 * Reads a squadron snapshot, raw vault SOL + SPL/Token-2022 balances, and open venue positions from chain.
 */
export function createAgentTreasurySource(
  rpc: RpcClient,
  options: ChainTreasurySourceOptions = {},
): TreasurySource {
  const now = options.now ?? Date.now;
  const venues = options.venues ?? [createJupiterReader()];

  return {
    async snapshot(multisig: Address): Promise<SquadronSnapshot> {
      const agentKey = options.agentKeyFor?.(multisig);
      return loadSquadron(rpc, multisig, {
        ...(options.vaultIndexes ? { vaultIndexes: options.vaultIndexes } : {}),
        ...(agentKey ? { agentKeys: [agentKey] } : {}),
      });
    },

    balances: async snapshot => (await balancesWithEvidence(snapshot)).balances,
    positions: async snapshot => (await positionsWithEvidence(snapshot)).positions,
    balancesWithEvidence,
    positionsWithEvidence,
  };

  async function balancesWithEvidence(snapshot: SquadronSnapshot) {
    let oldest = now();
    const rows = await Promise.all(snapshot.vaults.map(async (vault) => {
      const opts = { minContextSlot: snapshot.slot };
      const [sol, tokens] = await Promise.all([
        rpc.getSolBalance(vault.address, opts),
        rpc.getTokenBalances(vault.address, opts),
      ]);
      const out: ValuedBalance[] = [];
      const at = now();
      oldest = Math.min(oldest, checkedTreasuryTime(sol, at));
      const seen = new Set<Address>();
      for (const token of tokens) {
        if (token.owner !== vault.address || seen.has(token.account)) throw new Error("Unexpected token account.");
        seen.add(token.account);
        oldest = Math.min(oldest, checkedTreasuryTime(token.amount, at));
      }
      if (sol.value !== "0") {
        out.push({
          holder: "vault",
          vaultIndex: vault.index,
          owner: vault.address,
          asset: { mint: "SOL", symbol: "SOL", decimals: 9 },
          amount: sol.value,
        });
      }
      const nonzero = tokens.filter((t) => t.amount.value !== "0");
      if (nonzero.length === 0) return out;
      const mints = [...new Set(nonzero.map((t) => t.mint))];
      const infos = await rpc.getAccounts(mints, opts);
      if (infos.length !== mints.length) throw new Error("Incomplete mint account response.");
      const decimals = new Map<Address, number>();
      mints.forEach((mint, i) => {
        const info = infos[i];
        if (
          !info
          || info.address !== mint
          || !TOKEN_PROGRAM_IDS.some((id) => id === info.owner)
          || nonzero.some((t) => t.mint === mint && t.tokenProgram !== info.owner)
        ) {
          throw new Error(`Invalid token mint account ${mint}.`);
        }
        const bytes = Buffer.from(info.dataB64, "base64");
        if (bytes.length < 82 || bytes[45] !== 1) throw new Error(`Uninitialized token mint ${mint}.`);
        decimals.set(mint, bytes[44]!);
      });
      for (const token of nonzero) {
        const known = keylessAsset(token.mint);
        out.push({
          holder: "vault",
          vaultIndex: vault.index,
          owner: vault.address,
          asset: {
            mint: token.mint,
            decimals: decimals.get(token.mint)!,
            ...(known ? { symbol: known.symbol } : {}),
          },
          amount: token.amount.value,
        });
      }
      return out;
    }));
    return { balances: rows.flat(), observedAt: checkedTreasuryTime({ observedAt: oldest }, now()) };
  }

  async function positionsWithEvidence(snapshot: SquadronSnapshot) {
    const ctx: Ctx = { rpc, now: now() };
    const all = await Promise.all(venues.flatMap(venue => snapshot.vaults.map(async vault => {
      const read = venue.positionsWithEvidence ? await venue.positionsWithEvidence(ctx, vault.address)
        : { positions: await venue.positions(ctx, vault.address), observedAt: ctx.now };
      if (read.positions.some(p => p.owner !== vault.address)) throw new Error("Position owner mismatch.");
      checkedTreasuryTime(read, now());
      return read;
    })));
    const complete = now();
    const observedAt = Math.min(checkedTreasuryTime({ observedAt: ctx.now }, complete),
      ...all.map(r => checkedTreasuryTime(r, complete)));
    return { positions: all.flatMap(r => r.positions), observedAt };
  }
}

/** Builds a swap planner from the G-S1 gate result file when present; returns undefined when absent. */
export function createConfiguredSwapPlanner(env: NodeJS.ProcessEnv = process.env): SwapPlanner | undefined {
  const path = env.SWAP_GATE_FILE?.trim() || DEFAULT_SWAP_GATE_PATH;
  try {
    const gate = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return createSwapPlanner({ gate });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Invalid SWAP_GATE_FILE: the G-S1 result could not be read.");
  }
}

/** Builds the gated perps venue list from `proof/gates/`. */
export function createConfiguredPerpsVenues(gatesDir = DEFAULT_GATES_DIR): PerpsVenue[] {
  const reader = createJupiterReader();
  const jupiter: RegisteredVenue = {
    id: "jupiter",
    capabilities: {
      maturity: "production",
      settle: "keeper",
      symbols: ["SOL", "BTC", "ETH"],
      needsOnboarding: false,
      carryModel: "borrow",
    },
    status: (c, vault) => reader.status(c, vault),
    markets: (c) => reader.markets(c),
    quote: (c, r) => reader.quote(c, r),
    positions: (c, vault) => reader.positions(c, vault),
    positionsWithEvidence: (c, vault) => reader.positionsWithEvidence(c, vault),
    buildOpen,
    buildClose,
    buildOuterPrelude,
    settlement,
    decode,
    explainError,
  };
  const registry = createVenueRegistry({
    venues: [jupiter],
    async readGateFile(relPath: string): Promise<string | null> {
      const name = relPath.replace(/^proof\/gates\//, "");
      if (name.includes("..") || name.includes("/")) return null;
      try {
        return readFileSync(`${gatesDir}${name}`, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
  });
  return registry.list();
}
