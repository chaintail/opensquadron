import { memo, useCallback, useMemo, useSyncExternalStore } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Glyph } from "@opensquadron/ui-web";
import { Link, useIdentity, useSettings } from "../../app/index.ts";
import { onWalletChange, walletCurrent } from "../connect/walletCurrent.ts";
import { returnIndex, returnKeys, type ReturnKey } from "./returns.ts";
import "./resume.css";

const nothing = () => null;

/** A wallet can change accounts before the adapter or the shell notices. Retire the
 * old lookup on the first incompatible event, even if that address reconnects. */
function useCreator(key: string | undefined) {
  const adapter = useWallet().wallet?.adapter;
  const account = useMemo(() => {
    let retired = false;
    return {
      subscribe: (refresh: () => void) => onWalletChange(adapter, key, () => {
        retired = true;
        refresh();
      }),
      read: () => !retired && key && walletCurrent(adapter, key) ? key : null,
    };
  }, [adapter, key]);
  return useSyncExternalStore(account.subscribe, account.read, nothing);
}

function useIndex(kind: ReturnKey["kind"], key?: string) {
  const read = useCallback(() => key ? returnIndex({ kind, key }) : null, [kind, key]);
  const subscribe = useCallback((refresh: () => void) => {
    if (!key) return () => {};
    const changed = (event: StorageEvent) => {
      // Re-read the exact key. Event text may be untrusted or already superseded.
      if (event.key === key || event.key === null) refresh();
    };
    window.addEventListener("storage", changed);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, read, nothing);
}

function CheckLink({ path, kind, index }: { path: string; kind: ReturnKey["kind"]; index: string }) {
  return (
    <Link className="resume-check os-press" to={`${path}/${kind}`} data-testid={`resume-${kind}`}>
      <span className="resume-label">
        <span className="os-t-label">Proposal <bdi>#{index}</bdi></span>
        <span className="os-t-caption">Saved here. Status unknown.</span>
      </span>
      <span className="resume-action os-t-label">Check in {kind === "send" ? "Send" : "Swap"}<Glyph name="right" /></span>
    </Link>
  );
}

/** Same return path whether visiting the balance or looking for a past payment. */
export const Resume = memo(function Resume({ multisig }: { multisig: string }) {
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const creator = useCreator(settings.network === "mainnet-beta" && pair.ok && identity.mode === "wallet" ? identity.key : undefined);
  const keys = returnKeys(settings.network, multisig, creator, pair.ok);
  const send = useIndex("send", keys.send);
  const swap = useIndex("swap", keys.swap);
  if (!send && !swap) return null;
  const path = `/s/${encodeURIComponent(multisig)}`;
  return (
    <div className="resume-local" role="group" aria-label="Saved on this device" data-testid="resume-local">
      {send && <CheckLink path={path} kind="send" index={send} />}
      {swap && <CheckLink path={path} kind="swap" index={swap} />}
    </div>
  );
});
