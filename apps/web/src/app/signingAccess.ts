import type { Adapter, StandardWalletAdapter } from "@solana/wallet-adapter-base";
import type { Transaction, VersionedTransaction } from "@solana/web3.js";
import { decodeBase58 } from "./address.ts";
import type { Network } from "./settings.ts";

export type SigningOperation = "sign" | "send";
export type SigningInput = Transaction | VersionedTransaction;
type Refusal = "session" | "walletNetwork" | "unsupported";
type Capability = { source: object; method: unknown; legacy: boolean; v0: boolean };
type Access = Capability | Refusal;
type Wallet = StandardWalletAdapter["wallet"];
type Update = Partial<Pick<Wallet, "accounts" | "chains">> & { features?: object };
const SIGN = "solana:signTransaction";
const SEND = "solana:signAndSendTransaction";

function standard(adapter: Adapter) {
  return "standard" in adapter && adapter.standard === true;
}

function access(adapter: Adapter, key: string, network: Network, operation: SigningOperation, update?: Update): Access {
  try {
    if (!adapter.connected || adapter.publicKey?.toBase58() !== key) return "session";
    if (!standard(adapter)) {
      const versions = adapter.supportedTransactionVersions;
      const method = operation === "send" ? adapter.sendTransaction : Reflect.get(adapter, "signTransaction");
      if (typeof method !== "function") return "unsupported";
      return { source: adapter, method, legacy: versions?.has("legacy") ?? true, v0: versions?.has(0) ?? false };
    }

    const wallet = (adapter as StandardWalletAdapter).wallet;
    const accounts = update && "accounts" in update ? update.accounts : wallet.accounts;
    const account = Array.isArray(accounts) ? accounts[0] : undefined;
    const raw = decodeBase58(key);
    if (!account || account.address !== key || raw?.length !== 32 || !ArrayBuffer.isView(account.publicKey) ||
      account.publicKey.byteLength !== 32 || !raw.every((byte, i) => byte === account.publicKey[i])) return "session";

    const chains = update && "chains" in update ? update.chains : wallet.chains;
    const chain = network === "devnet" ? "solana:devnet" : "solana:mainnet";
    if (!Array.isArray(chains) || !Array.isArray(account.chains) || !chains.includes(chain) ||
      !account.chains.includes(chain)) return "walletNetwork";

    // The adapter's combined version set prefers sign-and-send even when the
    // application invokes sign-only. Inspect the method it will actually use.
    const features = update && "features" in update ? update.features : wallet.features;
    if (!features || !Array.isArray(account.features)) return "unsupported";
    const directSend = operation === "send" && SEND in features && account.features.includes(SEND);
    const id = directSend ? SEND : SIGN;
    if (!account.features.includes(id)) return "unsupported";
    const feature: unknown = Reflect.get(features, id);
    if (!feature || typeof feature !== "object" || !("version" in feature) || feature.version !== "1.0.0" ||
      !("supportedTransactionVersions" in feature) || !Array.isArray(feature.supportedTransactionVersions)) return "unsupported";
    const method = Reflect.get(feature, directSend ? "signAndSendTransaction" : "signTransaction");
    if (typeof method !== "function") return "unsupported";
    const versions = feature.supportedTransactionVersions;
    return { source: wallet, method, legacy: versions.includes("legacy"), v0: versions.includes(0) };
  } catch {
    return "session";
  }
}

function unchanged(a: Access, b: Access): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.source === b.source && a.method === b.method && a.legacy === b.legacy && a.v0 === b.v0;
}

/** Subscribe before review, not just for the duration of a prompt. A synchronous
 * change and return can be invisible to React as well as to the final key check. */
export function watchSigningAccess(adapter: Adapter, key: string, network: Network, operation: SigningOperation,
  invalidate: () => void) {
  const snapshot = access(adapter, key, network, operation);
  let live = true;
  let off: (() => void) | undefined;
  const retire = () => {
    if (!live) return;
    live = false;
    invalidate();
  };
  const matches = (update?: Update) => unchanged(snapshot, access(adapter, key, network, operation, update));
  const check = (update?: Update) => {
    if (live && (!matches(update) || (update && !matches()))) retire();
  };
  const connected = (account: { toBase58(): string }) => {
    try {
      if (account.toBase58() === key) check();
      else retire();
    } catch { retire(); }
  };
  adapter.on("disconnect", retire);
  adapter.on("connect", connected);
  if (standard(adapter)) {
    try {
      const wallet = (adapter as StandardWalletAdapter).wallet;
      off = wallet.features["standard:events"].on("change", check);
      if (typeof off !== "function") live = false;
    } catch { live = false; }
  }
  return {
    refusal(txs?: readonly SigningInput[]): Refusal | null {
      // A review may ask for its status while rendering. Retire a silent
      // change now and request the replacement render after this call.
      if (live && !matches()) {
        live = false;
        queueMicrotask(invalidate);
      }
      if (!live) return "session";
      if (txs === undefined) return snapshot === "session" ? "session" : null;
      if (typeof snapshot === "string") return snapshot;
      if (!txs.length) return "unsupported";
      for (const tx of txs) {
        const version = "version" in tx ? tx.version : "legacy";
        if (!(version === "legacy" ? snapshot.legacy : version === 0 && snapshot.v0)) return "unsupported";
      }
      return null;
    },
    stop() {
      live = false;
      adapter.off("disconnect", retire);
      adapter.off("connect", connected);
      try { off?.(); } catch { /* A disconnected wallet can no longer grant access. */ }
    },
  };
}
