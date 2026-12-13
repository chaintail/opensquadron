import { endpointPair } from "./settings.ts";
import type { Network, Settings } from "./settings.ts";

// Full genesis hashes, not the shortened wallet-standard chain identifiers.
// https://github.com/solana-labs/solana/blob/master/sdk/src/genesis_config.rs
export const GENESIS_HASH: Readonly<Record<Network, string>> = {
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
};

export type NetworkFailure = "providers" | "unavailable" | "wrongCluster" | "session" | "busy"
  | "walletNetwork" | "unsupported" | "uncertain";
export class SigningNetworkError extends Error {
  readonly reason: NetworkFailure;
  constructor(reason: NetworkFailure, network: Network) {
    const chain = network === "devnet" ? "Devnet" : "Mainnet";
    super({
      providers: "Choose two independent RPC providers in Settings before signing.",
      unavailable: "Couldn’t verify the network with both RPC providers. Check your connection and retry.",
      wrongCluster: `An RPC provider is on a different network. Choose two ${chain} providers in Settings.`,
      session: "The wallet or network changed. Review this request again before signing.",
      walletNetwork: `The wallet and selected account must both support ${chain}. Check the network and reconnect.`,
      unsupported: "This wallet or account can’t sign this transaction type. Choose a compatible wallet and review again.",
      uncertain: "The wallet changed after receiving a submission request. Check the transaction status before trying again.",
      busy: "Finish the current wallet request first.",
    }[reason]);
    this.name = "SigningNetworkError";
    this.reason = reason;
  }
}

/** No portfolio cache, retries, redirects, provider substitution, credentials or logged URLs. */
export async function verifySigningNetwork(settings: Settings, request = globalThis.fetch): Promise<void> {
  const endpoints = endpointPair(settings);
  if (!endpoints.ok) throw new SigningNetworkError("providers", settings.network);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 8_000);
  try {
    await Promise.all(endpoints.pair.map(async (endpoint) => {
      const id = crypto.randomUUID();
      const result = await request(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "getGenesisHash", params: [], id }),
        cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: deadline.signal,
      });
      if (!result.ok || result.redirected || Number(result.headers.get("content-length")) > 4096) throw new Error();
      const text = await result.text();
      if (text.length > 4096) throw new Error();
      const reply: unknown = JSON.parse(text);
      if (!reply || typeof reply !== "object" || !("jsonrpc" in reply) || reply.jsonrpc !== "2.0" ||
        !("id" in reply) || reply.id !== id || "error" in reply || !("result" in reply) ||
        typeof reply.result !== "string" || deadline.signal.aborted) throw new Error();
      if (reply.result !== GENESIS_HASH[settings.network]) {
        throw new SigningNetworkError("wrongCluster", settings.network);
      }
    }));
  } catch (error) {
    if (error instanceof SigningNetworkError) throw error;
    throw new SigningNetworkError("unavailable", settings.network);
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

export function sameConnection(a: Settings, b: Settings): boolean {
  return a.network === b.network && a.serverUrl === b.serverUrl &&
    a.rpcPrimary === b.rpcPrimary && a.rpcSecondary === b.rpcSecondary;
}

/** Pin the account and settings across verification, and across a wallet returning a signature. */
export async function requestVerifiedSignature<T>(
  settings: Settings, current: () => boolean, sign: () => Promise<T>, request = globalThis.fetch,
): Promise<T> {
  const check = () => {
    if (!current()) throw new SigningNetworkError("session", settings.network);
  };
  check();
  await verifySigningNetwork(settings, request);
  check();
  const signed = await sign();
  check();
  return signed;
}
