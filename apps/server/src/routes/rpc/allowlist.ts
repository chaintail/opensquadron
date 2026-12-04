/**
 * Methods the proxy forwards. Everything else is refused before it reaches a provider.
 * Reads, plus the two calls a hosted client needs to send a transaction it signed itself.
 */
export const READ_METHODS: readonly string[] = Object.freeze([
  "getAccountInfo",
  "getBalance",
  "getBlockHeight",
  "getBlockTime",
  "getEpochInfo",
  "getFeeForMessage",
  "getGenesisHash",
  "getHealth",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getRecentPrioritizationFees",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getSlot",
  "getTokenAccountBalance",
  "getTokenAccountsByDelegate",
  "getTokenAccountsByOwner",
  "getTokenLargestAccounts",
  "getTokenSupply",
  "getTransaction",
  "getVersion",
  "isBlockhashValid",
]);

/** Methods that put a transaction on the network or run one; they get the tighter send limit. */
export const SEND_METHODS: readonly string[] = Object.freeze(["sendTransaction", "simulateTransaction"]);

const allowed = new Set<string>([...READ_METHODS, ...SEND_METHODS]);
const sending = new Set<string>(SEND_METHODS);

export const isAllowedMethod = (method: string): boolean => allowed.has(method);
export const isSendMethod = (method: string): boolean => sending.has(method);
