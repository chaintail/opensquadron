/**
 * Browser test support for S09 and S10: an injected wallet-standard wallet for a chosen member key,
 * the fixture squadron's keys, and the harness URL for a named data set.
 */
export const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
/** The fixture data's reading time; the browser clock is pinned a few seconds after it. */
export const OBSERVED_AT = 1796385600000;
export const PINNED_NOW = OBSERVED_AT + 4000;

export const KEYS = {
  treasurer: "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL",
  controller: "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf",
  director: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58",
} as const;

export const WALLET_NAME = "Desk wallet";
export const FORMER_MEMBER = "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj";

/**
 * Runs in the page before any app script: registers one wallet-standard wallet holding `key` and
 * marks it as the last used wallet so the app connects to it on load. It signs nothing.
 */
export function injectWallet(args: { key: string; name: string }): void {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const decode = (text: string): Uint8Array => {
    const bytes: number[] = [];
    for (const c of text) {
      let carry = ALPHABET.indexOf(c);
      for (let i = 0; i < bytes.length; i++) {
        carry += (bytes[i] ?? 0) * 58;
        bytes[i] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) {
        bytes.push(carry & 0xff);
        carry >>= 8;
      }
    }
    for (const c of text) {
      if (c !== "1") break;
      bytes.push(0);
    }
    return Uint8Array.from(bytes.reverse());
  };
  const chains = ["solana:mainnet", "solana:devnet"] as const;
  const account = { address: args.key, publicKey: decode(args.key), chains, features: ["solana:signTransaction"] as const, label: args.name };
  const listeners: Record<string, ((p: unknown) => void)[]> = {};
  const wallet = {
    version: "1.0.0" as const,
    name: args.name,
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHBhdGggZD0iTTggMSAxNC4yIDE0LjYgOCAxMSAxLjggMTQuNloiLz48L3N2Zz4=" as const,
    chains,
    accounts: [] as (typeof account)[],
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          wallet.accounts = [account];
          for (const l of listeners.change ?? []) l({ accounts: wallet.accounts });
          return { accounts: wallet.accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          wallet.accounts = [];
          for (const l of listeners.change ?? []) l({ accounts: [] });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (event: string, listener: (p: unknown) => void) => {
          (listeners[event] ??= []).push(listener);
          return () => {
            listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
          };
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async () => {
          document.documentElement.dataset.walletRequested = "yes";
          throw new Error("This wallet does not sign");
        },
      },
    },
  };
  window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(args.name));
  const register = (api: { register: (w: unknown) => void }) => api.register(wallet);
  window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
}

/** Starts watching `key` (watch-only identity) before the app loads. */
export function injectWatch(key: string): void {
  window.localStorage.setItem("opensquadron.watch.v1", key);
}

export type Scenario =
  | "accessibility"
  | "twoOrders" | "lateReading" | "repeatedLeg" | "closedOrder"
  | "nested" | "batch" | "paged" | "records" | "payments" | "paymentRepeat" | "paymentMixed"
  | "default" | "needs4" | "needsEmpty" | "loading" | "error" | "stale" | "mismatch" | "ready" | "execFailed"
  | "repropose" | "keeperWait" | "approveExecute" | "staleStrip"
  | "search" | "cancelVote" | "staleApproved" | "missingUnlock" | "cachedDetail";

/** The path under test always uses an isolated fixture provider. */
export function urlFor(scenario: Scenario, at: string): string {
  return `/src/features/proposals/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(at)}`;
}

export const listPath = (tab?: "active" | "history") => `/s/${MULTISIG}/proposals${tab ? `?tab=${tab}` : ""}`;
export const detailPath = (index: string) => `/s/${MULTISIG}/proposals/${index}`;
