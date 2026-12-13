/** Read-only transfer handoff. No form, simulation, wallet connection or signing path mounts here. */
import { useEffect, useState } from "react";
import { Button, KitStyles, ToneTag } from "@opensquadron/ui-web";
import { useAccountBalances, useSquadron } from "../../data/api/index.ts";
import { assetIdentity, sendLabel } from "./model.ts";
import { changedDraft, checkDraftSource, checkTransferDraft, expiredDraft } from "./transferDraft.ts";
import type { TransferDraft, TransferTerms } from "./transferDraft.ts";

/** A single optional wrap point keeps both halves legible without adding copyable spaces. */
function AddressValue({ address }: { address: string }) {
  const split = Math.ceil(address.length / 2);
  return <bdi dir="ltr">{address.slice(0, split)}<wbr />{address.slice(split)}</bdi>;
}

export function DraftStop({ problem, fresh }: { problem: string; fresh: () => void }) {
  return (
    <section className="s07 s07-draft" data-testid="s07-draft-stop">
      <KitStyles />
      <div className="os-card">
        <h1 className="os-t-title">Can’t use this draft</h1>
        <p className="os-t-body" role="alert">{problem}</p>
        <Button onClick={fresh} testId="s07-fresh">Start fresh</Button>
      </div>
    </section>
  );
}

export function DraftPreview({ draft, hash, path, network, copy, fresh }: {
  draft: TransferDraft;
  hash: string;
  path: string;
  network: string;
  copy: (terms: TransferTerms) => void;
  fresh: () => void;
}) {
  const { terms, expiresAt } = draft;
  const { multisig, vaultIndex, mint, to, amount, memo } = terms;
  const squadron = useSquadron({ multisig });
  const balances = useAccountBalances({ multisig, vaultIndex });
  const [now, setNow] = useState(Date.now);
  const [stop, setStop] = useState("");
  const expired = now >= expiresAt;
  useEffect(() => {
    if (stop || expired) return;
    const tick = () => setNow(previous => Math.max(previous, Date.now()));
    const timer = setInterval(tick, 1_000);
    window.addEventListener("pageshow", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pageshow", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [expired, stop]);
  const seconds = Math.ceil((expiresAt - now) / 1_000);
  if (stop || expired) return <DraftStop fresh={fresh} problem={stop || expiredDraft} />;

  const failed = squadron.isError || balances.isError;
  const result = !failed && squadron.data && balances.data ? checkDraftSource(terms, squadron.data, balances.data) : null;
  const source = result && "holding" in result ? result : null;
  const problem = result && "problem" in result ? result.problem : "";
  const asset = source?.holding.asset;
  const vault = source?.vault;
  const useDetails = () => {
    const location = window.location;
    if (location.hash !== hash || location.search || location.pathname !== path) return setStop(changedDraft);
    const latest = checkTransferDraft(location.hash, location.search, multisig, Date.now());
    if ("problem" in latest) return setStop(latest.problem);
    if (!source || !squadron.data || !balances.data) return;
    const checked = checkDraftSource(latest.terms, squadron.data, balances.data);
    if ("problem" in checked) return setStop(checked.problem);
    copy(latest.terms);
  };
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <section className="s07 s07-draft" data-testid="s07-draft" aria-labelledby="s07-draft-title">
      <KitStyles />
      <div className="os-card">
        <div className="s07-topline">
          <ToneTag tone="review" glyph={null}>Assistant draft</ToneTag>
          <span className="os-t-caption" role="timer" data-numeric="">Expires in {time}</span>
        </div>
        <h1 id="s07-draft-title" className="os-t-title">Review transfer draft</h1>
        <p className="os-t-body">Anyone can create this link. Verify the recipient and amount independently.</p>
        <div className="s07-draft-value">
          <strong data-numeric="" data-testid="s07-draft-value">{amount} {asset ? sendLabel(asset) : mint === "SOL" ? "SOL" : "tokens"}</strong>
          {asset ? <span className="os-t-caption">{assetIdentity(asset)}</span> : null}
        </div>
        <dl className="s07-draft-terms">
          <div><dt>Squadron · {network}</dt><dd><AddressValue address={multisig} /></dd></div>
          <div><dt>From Vault {vaultIndex}</dt><dd>{vault ? <AddressValue address={vault} /> : squadron.isPending ? "Checking…" : "Unavailable"}</dd></div>
          {mint !== "SOL" ? <div><dt>Token mint</dt><dd><AddressValue address={mint} /></dd></div> : null}
          <div><dt>Recipient</dt><dd><AddressValue address={to} /></dd></div>
          <div><dt>Memo</dt><dd><bdi className="s07-memotext">{memo || "No memo"}</bdi></dd></div>
        </dl>
        {failed ? <div role="alert" className="s07-note">
          <p>Couldn’t check Vault {vaultIndex} and its balances.</p>
          <Button small onClick={() => { void squadron.refetch(); void balances.refetch(); }}>Try again</Button>
        </div> : problem ? <p role="alert" className="s07-note s07-note--stop">{problem}</p> :
          !source ? <p role="status">Checking your vault and balance…</p> :
            <p className="os-t-caption">This copies the details into Send. You can edit them before reviewing a proposal.</p>}
        <div className="s07-draft-actions">
          <Button tone="primary" disabled={!source} onClick={useDetails} testId="s07-use-draft">Use these details</Button>
          <Button onClick={fresh} testId="s07-fresh">Start fresh</Button>
        </div>
      </div>
    </section>
  );
}
