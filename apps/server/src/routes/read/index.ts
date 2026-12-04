import { SolanaRpc } from '@opensquadron/solana';
import type { CoreServices } from '../../core/index.ts';
import { createChainReadSource } from './source.ts';
import { createReadRouter } from './router.ts';

export { createReadRouter } from './router.ts';
export type { ReadSource } from './router.ts';
export { createChainReadSource } from './source.ts';

/** The folder loader mounts these public, rate-limited projections at /v1. */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const secondary = env.READ_RPC_SECONDARY?.trim() || (new URL(core.config.rpcUrl).hostname === 'api.mainnet-beta.solana.com'
    ? 'https://solana-rpc.publicnode.com' : 'https://api.mainnet-beta.solana.com');
  // Public Solana accepts token-owner queries individually but rejects their JSON-RPC batch.
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], { timeoutMs: core.config.rpcTimeoutMs, retries: 0, batchSize: 1 });
  // Vault PDA seeds are not enumerable from a multisig account. Operators may name additional
  // indexes; vault 0 and every spending-limit vault are included by loadSquadron.
  const indexes = env.READ_VAULT_INDEXES?.split(',').map(value => Number(value.trim())) ?? [];
  if (indexes.some(index => !Number.isInteger(index) || index < 0 || index > 255)) throw new Error('Invalid READ_VAULT_INDEXES');
  return createReadRouter(createChainReadSource(rpc, { vaultIndexes: indexes }));
}
