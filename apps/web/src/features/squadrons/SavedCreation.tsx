import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useIdentity, useSettings } from "../../app/index.ts";
import { onWalletChange, walletCurrent } from "../connect/walletCurrent.ts";

const action = { title: "Review squadron creation", detail: "Saved here. Status unknown." };
type Props = { children: (saved: typeof action | null) => ReactNode };
const none = () => null;

/** There may be no saved squadron yet. Never search storage by address or expose
 * receipt contents here. Create owns all status requests and reconciliation. */
export function SavedCreation({ children }: Props) {
  const { identity } = useIdentity();
  return identity.mode === "wallet"
    ? <WalletCreation creator={identity.key}>{children}</WalletCreation>
    : children(null);
}

function WalletCreation({ creator, children }: Props & { creator: string }) {
  const adapter = useWallet().wallet?.adapter;
  const { settings: { network } } = useSettings();
  // Check this exact slot before importing the PDA and signer-key validators.
  const key = `opensquadron.creation.v1.${network}.${creator}`;
  const store = useMemo(() => {
    let retired = false;
    return {
      read() {
        if (retired || !walletCurrent(adapter, creator)) return null;
        try {
          const value = window.localStorage.getItem(key);
          return value && value.length <= 1024 ? value : null;
        } catch { return null; }
      },
      subscribe(refresh: () => void) {
        const off = onWalletChange(adapter, creator, () => {
          retired = true;
          refresh();
        });
        const changed = (event: StorageEvent) => {
          if (event.key === key || event.key === null) refresh();
        };
        window.addEventListener("storage", changed);
        window.addEventListener("pageshow", refresh);
        window.addEventListener("focus", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => {
          off();
          window.removeEventListener("storage", changed);
          window.removeEventListener("pageshow", refresh);
          window.removeEventListener("focus", refresh);
          document.removeEventListener("visibilitychange", refresh);
        };
      },
    };
  }, [adapter, creator, key]);
  const raw = useSyncExternalStore(store.subscribe, store.read, none);
  const [reader, setReader] = useState<typeof import("../create/receipt.ts")>();
  const needed = raw !== null && !reader;
  useEffect(() => {
    if (!needed) return;
    let live = true;
    void import("../create/receipt.ts").then(module => {
      if (live) setReader(module);
    }, () => { /* The ordinary Create link still opens its own review. */ });
    return () => { live = false; };
  }, [needed]);
  const verified = useMemo(() => {
    if (!raw || !reader) return false;
    const receipt = reader.loadReceipt({ creator, network }, { getItem: slot => slot === key ? raw : null });
    return !!receipt && typeof receipt === "object";
  }, [raw, reader, creator, network, key]);
  return children(verified ? action : null);
}
