import type { Adapter, StandardWalletAdapter } from "@solana/wallet-adapter-base";
import { decodeBase58 } from "../../app/address.ts";

type Source = Adapter | null | undefined;

function standard(adapter: Source) {
  return adapter && "standard" in adapter && adapter.standard === true
    ? (adapter as StandardWalletAdapter).wallet : undefined;
}

function same(account: { address: string; publicKey: ArrayLike<number> } | undefined, key: string) {
  const raw = decodeBase58(key);
  return !!account && account.address === key && raw?.length === 32 && account.publicKey.length === 32 &&
    raw.every((byte, i) => account.publicKey[i] === byte);
}

/** Recheck the account exposed by the wallet as well as its adapter. During a
 * prompt the adapter can still be pointing at a now-disconnected account. */
export function walletCurrent(adapter: Source, key: string | undefined): boolean {
  try {
    if (!adapter?.connected || !key || adapter.publicKey?.toBase58() !== key) return false;
    const wallet = standard(adapter);
    return !wallet || same(wallet.accounts[0], key);
  } catch { return false; }
}

/** End a review or a session on the first incompatible account event, even if
 * a wallet immediately reconnects the previous key before React can render. */
export function onWalletChange(adapter: Source, key: string | undefined, invalidate: () => void) {
  if (!adapter || !key) return () => {};
  let live = true;
  const end = () => {
    if (!live) return;
    live = false;
    invalidate();
  };
  const check = () => { if (!walletCurrent(adapter, key)) end(); };
  const accountChanged = (account: { toBase58(): string }) => {
    if (account.toBase58() !== key) end();
    else check();
  };
  adapter.on("disconnect", end);
  adapter.on("connect", accountChanged);
  let off: (() => void) | undefined;
  try {
    off = standard(adapter)?.features["standard:events"].on("change", ({ accounts }) => {
      if (accounts && !same(accounts[0], key)) end();
      else check();
    });
  } catch { end(); }
  check();
  return () => {
    live = false;
    adapter.off("disconnect", end);
    adapter.off("connect", accountChanged);
    off?.();
  };
}
