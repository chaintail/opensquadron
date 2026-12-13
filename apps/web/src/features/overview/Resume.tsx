import { memo, useCallback, useMemo, useSyncExternalStore } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Glyph } from "@opensquadron/ui-web";
import { Link, useIdentity, useSettings } from "../../app/index.ts";
import { onWalletChange, walletCurrent } from "../connect/walletCurrent.ts";
import type { Viewer } from "./model.ts";
import { creationMatches, returnIndex, returnKeys, type ReturnKey } from "./returns.ts";
import "./resume.css";

const nothing = () => null;

/** A wallet can change accounts before the adapter or the shell notices. Retire the
 * old lookup on the first incompatible event, even if that address reconnects. */
export function useCurrentViewer(): Viewer {
  const { identity, canSign } = useIdentity();
  const key = identity.mode === "wallet" ? identity.key : undefined;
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
  const current = useSyncExternalStore(account.subscribe, account.read, nothing);
  return { key: identity.mode === "watch" ? identity.key : current, canSign: canSign && current !== null };
}

function useReceipt(key: string | undefined, read: () => string | null) {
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

function useIndex(kind: ReturnKey["kind"], key?: string) {
  const read = useCallback(() => key ? returnIndex({ kind, key }) : null, [kind, key]);
  return useReceipt(key, read);
}

type CheckProps = { kind: "create" } | { path: string; kind: ReturnKey["kind"]; index: string };

function CheckLink(props: CheckProps) {
  const { kind } = props;
  const path = kind === "create" ? "/create" : `${props.path}/${kind}`;
  const action = kind === "create" ? "Review setup" : kind === "send" ? "Check in Send" : "Check in Swap";
  return (
    <Link className="resume-check os-press" to={path} data-testid={`resume-${kind}`}>
      <span className="resume-label">
        <span className="os-t-label">{kind === "create" ? "Squadron creation" : <>Proposal <bdi>#{props.index}</bdi></>}</span>
        <span className="os-t-caption">Saved here. Status unknown.</span>
      </span>
      <span className="resume-action os-t-label">{action}<Glyph name="right" /></span>
    </Link>
  );
}

/** Same return path whether visiting the balance or looking for a past payment. */
export const Resume = memo(function Resume({ multisig }: { multisig: string }) {
  const viewer = useCurrentViewer();
  return <ResumeLinks multisig={multisig} creator={viewer.canSign ? viewer.key : null} />;
});

export const ResumeLinks = memo(function ResumeLinks({ multisig, creator }: { multisig: string; creator: string | null }) {
  const { settings, pair } = useSettings();
  const keys = returnKeys(settings.network, multisig, creator, pair.ok);
  const send = useIndex("send", keys.send);
  const swap = useIndex("swap", keys.swap);
  const readCreation = useCallback(() => keys.create && creator && creationMatches(settings.network, creator, multisig)
    ? multisig : null, [keys.create, settings.network, creator, multisig]);
  const creation = useReceipt(keys.create, readCreation);
  if (!send && !swap && !creation) return null;
  const path = `/s/${encodeURIComponent(multisig)}`;
  return (
    <div className="resume-local" role="group" aria-label="Saved on this device" data-testid="resume-local">
      {send && <CheckLink path={path} kind="send" index={send} />}
      {swap && <CheckLink path={path} kind="swap" index={swap} />}
      {creation && <CheckLink kind="create" />}
    </div>
  );
});
