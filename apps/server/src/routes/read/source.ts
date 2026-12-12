import { TOKEN_PROGRAM_IDS, ValuedBalanceSchema } from '@opensquadron/contracts';
import type { Address, Ctx, ProposalView, RpcClient, SquadronSnapshot, ValuedBalance } from '@opensquadron/contracts';
import { createKeylessMarket, keylessAsset } from '@opensquadron/market';
import type { KeylessMarket } from '@opensquadron/market';
import { findMemberNonceAccounts, healthFindings, loadProposals, loadSquadron } from '@opensquadron/squads';
import { createJupiterReader } from '@opensquadron/venue-jupiter';
import { compare } from '@opensquadron/risk';
import { HttpError } from '../../core/errors.ts';
import { checkedTime } from './evidence.ts';
import type { BalanceRead, PositionRead } from './evidence.ts';
import type { ReadSource } from './router.ts';

/** Receipts expose a provider origin; credentials in paths and query strings stay on the server. */
function publicEndpoint(endpoint: string): string { return new URL(endpoint).origin; }

export function createChainReadSource(rpc: RpcClient, options: {
  market?: KeylessMarket;
  venue?: Pick<ReturnType<typeof createJupiterReader>, 'positions'> &
    Partial<Pick<ReturnType<typeof createJupiterReader>, 'positionsWithEvidence'>>;
  now?: () => number;
  vaultIndexes?: number[];
} = {}): ReadSource {
  const now = options.now ?? Date.now;
  const market = options.market ?? createKeylessMarket({
    accounts: { async read(addresses) {
      const accounts = await rpc.getAccounts([...addresses]);
      return { accounts: accounts.map(a => a ? Uint8Array.from(Buffer.from(a.dataB64, 'base64')) : null), slot: Math.max(0, ...accounts.map(a => a?.slot ?? 0)), endpoint: publicEndpoint(rpc.endpoint) };
    } },
  });
  const venue = options.venue ?? createJupiterReader();
  const proposalsBySnapshot = new WeakMap<SquadronSnapshot, Promise<ProposalView[]>>();
  async function proposals(snapshot: SquadronSnapshot): Promise<ProposalView[]> {
    let pending = proposalsBySnapshot.get(snapshot);
    if (!pending) {
      pending = (async () => {
        const result: ProposalView[] = [];
        let beforeIndex: string | undefined;
        // An incomplete scan must not become a smaller pending count or a health pass.
        for (let page = 0; page < 20; page++) {
          const rows = await loadProposals(rpc, snapshot.multisig, { limit: 50, beforeIndex, minContextSlot: snapshot.slot });
          result.push(...rows);
          if (rows.length < 50) return result;
          beforeIndex = rows.at(-1)!.index;
        }
        throw new Error('Proposal scan exceeded 1000 retained proposals');
      })();
      proposalsBySnapshot.set(snapshot, pending);
    }
    return pending;
  }
  return {
    async snapshot(multisig) {
      if (!await rpc.getAccount(multisig)) throw new HttpError(404, 'MULTISIG_NOT_FOUND', 'This multisig account was not found.');
      return loadSquadron(rpc, multisig, { vaultIndexes: options.vaultIndexes });
    },
    proposals,
    positions: async snapshot => (await positionsWithEvidence(snapshot)).positions,
    positionsWithEvidence,
    balances: async snapshot => (await balancesWithEvidence(snapshot)).balances,
    balancesWithEvidence,
    async health(snapshot) {
      const rows = await proposals(snapshot);
      const nonce = await findMemberNonceAccounts(rpc, snapshot.members.map(m => m.key), { minContextSlot: snapshot.slot }).then(found => ({ accounts: { found } })).catch(() => ({}));
      return healthFindings(snapshot, { proposals: rows, nonce }, { now: now(), endpoint: publicEndpoint(rpc.endpoint) });
    },
  };

  async function positionsWithEvidence(snapshot: SquadronSnapshot): Promise<PositionRead> {
    const context: Ctx = { rpc, now: now() };
    const reads = await Promise.all(snapshot.vaults.map(async vault => {
      const row: PositionRead = venue.positionsWithEvidence
        ? await venue.positionsWithEvidence(context, vault.address)
        : { positions: await venue.positions(context, vault.address), observedAt: context.now };
      if (row.positions.some(p => p.owner !== vault.address)) throw new Error('Position owner mismatch');
      checkedTime(row, now());
      return row;
    }));
    const contributing = reads.filter(r => r.positions.length);
    const complete = contributing.length && contributing.every(r => r.sourceAt !== undefined);
    return {
      positions: reads.flatMap(r => r.positions),
      observedAt: Math.min(context.now, ...reads.map(r => r.observedAt)),
      ...(complete ? { sourceAt: Math.min(...contributing.map(r => r.sourceAt!)) } : {}),
    };
  }

  async function balancesWithEvidence(snapshot: SquadronSnapshot): Promise<BalanceRead> {
    let oldest = Number.POSITIVE_INFINITY;
    const holdings = (await Promise.all(snapshot.vaults.map(async vault => {
      const opts = { minContextSlot: snapshot.slot };
      const [sol, tokens] = await Promise.all([rpc.getSolBalance(vault.address, opts), rpc.getTokenBalances(vault.address, opts)]);
      const clock = now();
      oldest = Math.min(oldest, checkedTime(sol, clock));
      const seen = new Set<Address>();
      for (const token of tokens) {
        if (token.owner !== vault.address || seen.has(token.account)) throw new Error('Unexpected token balance');
        seen.add(token.account);
        oldest = Math.min(oldest, checkedTime(token.amount, clock));
      }
      const rows: ValuedBalance[] = [{ holder: 'vault', vaultIndex: vault.index, owner: vault.address, asset: { mint: 'SOL', symbol: 'SOL', decimals: 9 }, amount: sol.value }];
      const nonzero = tokens.filter(t => t.amount.value !== '0');
      const mints = [...new Set(nonzero.map(t => t.mint))];
      const infos = await rpc.getAccounts(mints, opts);
      if (infos.length !== mints.length) throw new Error('Incomplete mint response');
      const decimals = new Map(mints.map((mint, i) => {
        const info = infos[i];
        if (!info || info.address !== mint || !TOKEN_PROGRAM_IDS.some(id => id === info.owner) || nonzero.some(t => t.mint === mint && t.tokenProgram !== info.owner)) throw new Error('Invalid mint account');
        const bytes = Buffer.from(info.dataB64, 'base64');
        if (bytes.length < 82 || bytes[45] !== 1) throw new Error('Uninitialized mint');
        return [mint, bytes[44]!] as const;
      }));
      for (const token of nonzero) {
        const known = keylessAsset(token.mint);
        rows.push({ holder: 'vault', vaultIndex: vault.index, owner: vault.address, asset: { mint: token.mint, decimals: decimals.get(token.mint)!, ...(known ? { symbol: known.symbol } : {}) }, amount: token.amount.value });
      }
      return rows;
    }))).flat().filter(b => b.amount !== '0');
    checkedTime({ observedAt: oldest }, now());
    if (!holdings.length) return { balances: [], observedAt: oldest };
    const prices = await market.prices([...new Set(holdings.map(b => b.asset.mint))]);
    const balances = holdings.map(b => {
      const price = prices[b.asset.mint];
      if (!price || compare(price.value, '0') <= 0) throw new Error('A holding has no current valuation');
      checkedTime(price, now());
      return ValuedBalanceSchema.parse({ ...b, price: { ...price, ...(price.endpoint ? { endpoint: publicEndpoint(price.endpoint) } : {}) } });
    });
    checkedTime({ observedAt: oldest }, now());
    return { balances, observedAt: oldest };
  }
}
