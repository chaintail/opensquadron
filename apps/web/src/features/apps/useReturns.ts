import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { readSubmission } from "../send/receipt.ts";
import { pendingKey, swapReceipt } from "../swap/submission.ts";
import type { AppResult } from "../import/request.ts";
import { followUps, matches, reviewed, REMEMBER_MS } from "./outcome.ts";
import type { Kind, Outcome, Receipts } from "./outcome.ts";
import { validVault, type Vault } from "./sites.ts";

type Adapter = NonNullable<WalletContextState["wallet"]>["adapter"];

/** App.tsx replaces the client on network, endpoint and watch-only changes.
 * A return hint lives in one tab for at most 15 minutes. No grant or site survives. */
class Recent {
  private value: Outcome | null = null;
  private readonly listeners = new Set<() => void>();
  private cleanup?: () => void;

  current = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  clear = () => {
    if (!this.value) return;
    this.value = null;
    this.cleanup?.();
    delete this.cleanup;
    this.listeners.forEach(update => update());
  };

  put(value: Outcome, adapter: Adapter) {
    this.clear();
    this.value = value;
    const timer = window.setTimeout(this.clear, REMEMBER_MS);
    window.addEventListener("pagehide", this.clear);
    adapter.on("disconnect", this.clear);
    adapter.on("connect", this.clear);
    this.cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", this.clear);
      adapter.off("disconnect", this.clear);
      adapter.off("connect", this.clear);
    };
    this.listeners.forEach(update => update());
  }
}

const tabs = new WeakMap<object, Recent>();
function forConnection(client: object) {
  let recent = tabs.get(client);
  if (!recent) {
    recent = new Recent();
    tabs.set(client, recent);
  }
  return recent;
}

export function useReturns(multisig: string, signer: string | null, adapter: Adapter | undefined,
  vaults: readonly Vault[] | undefined) {
  const recent = forConnection(useQueryClient());
  const last = useSyncExternalStore(recent.subscribe, recent.current);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const paymentKey = `opensquadron.import.pending.v1:Mainnet:${multisig}`;
  const swapKey = signer && pendingKey(multisig, signer);
  function receipts(): Receipts {
    return { payment: readSubmission(paymentKey), swap: swapKey ? swapReceipt(swapKey) : { kind: "empty" } };
  }
  useEffect(() => {
    if (!signer) return;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === paymentKey || event.key === swapKey) refresh();
    };
    window.addEventListener("storage", changed);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [paymentKey, swapKey, signer]);

  const scope = (vault: Vault) => ({ network: "mainnet-beta" as const, signer: signer ?? "", multisig, vault });
  const walletActive = () => signer && adapter?.connected && adapter.publicKey?.toBase58() === signer;
  const vault = last && vaults?.find(v => v.index === last.vaultIndex);
  const restore = vault && vaults && validVault(multisig, vaults, vault) && walletActive() &&
    matches(last, scope(vault), receipts(), Date.now()) ? vault : null;
  useEffect(() => {
    if (last && vaults && !restore && recent.current() === last) recent.clear();
  }, [last, recent, restore, vaults]);

  return {
    restore,
    clear: recent.clear,
    actions: (selected: Vault) => walletActive() ? followUps(scope(selected), receipts(), last, Date.now()) : [],
    save: (selected: Vault, kind: Kind, result: AppResult) => {
      if (!adapter || !walletActive()) return;
      const outcome = reviewed(scope(selected), kind, result, receipts()[kind], Date.now());
      if (outcome) recent.put(outcome, adapter);
    },
  };
}
