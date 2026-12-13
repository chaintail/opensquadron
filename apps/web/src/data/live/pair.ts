import type { DataProvider } from "../api/provider.ts";

export type StartupPair =
  | { ok: true; pair: readonly [string, string] }
  | { ok: false; problem: "secondMissing" | "sameHost" | "invalid" };

/** Incomplete configuration blocks every read, before any chain code loads. */
export function unavailablePair(pair: Extract<StartupPair, { ok: false }>): DataProvider {
  const reason = pair.problem === "secondMissing"
    ? "Set a second independent RPC endpoint in Connection settings."
    : pair.problem === "sameHost"
      ? "The two RPC endpoints must come from two different providers."
      : "Check the RPC endpoints in Connection settings. Use HTTPS URLs.";
  return { async read() { throw new Error(reason); } };
}
