import { useState } from "react";
import { DEFAULT_SLIPPAGE_BPS } from "@opensquadron/swap";
import { vaultPda } from "@opensquadron/txcheck";
import { Button, KitStyles } from "@opensquadron/ui-web";
import { navigate, usePushedScreen } from "../../app/index.ts";
import { useAccountBalances, useSquadron } from "../../data/api/index.ts";
import { useClock } from "../intel/useChecks.ts";
import { readDraft } from "../mcp/draft.ts";
import { amountOf, bpsText, choices, choosePair, draftSlippageAllowed, selectionProblem, sourceKey, unit } from "./model.ts";

export interface SwapPrefill {
  vault: string;
  from: string;
  to: string;
  source: string;
  text: string;
  slippage: number;
}

interface Props {
  multisig: string;
  hash: string;
  search: string;
  mainnet: boolean;
  apply: (prefill?: SwapPrefill) => void;
}

const stale = "This swap draft is invalid or has expired. Start a new swap or request another draft.";

/** A draft is only a suggestion. Keep its values out of RPC quote requests until accepted. */
export function SwapDraft({ multisig, hash, search, mainnet, apply }: Props) {
  const [arrival] = useState(() => ({ hash, search, path: window.location.pathname, time: Date.now() }));
  const [changed, setChanged] = useState(false);
  const now = useClock(1000);
  const original = !arrival.search && readDraft(arrival.hash, multisig, arrival.time);
  const draft = original && original.request.tool === "draft_swap" ? original : null;
  const args = draft?.request.tool === "draft_swap" ? draft.request.args : null;
  const index = args?.vaultIndex ?? 0;
  const bps = args?.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const expired = changed || arrival.hash !== hash || arrival.search !== search || !draft || !args ||
    draft.expiresAt <= now;
  const supported = draftSlippageAllowed(bps);
  const enabled = !expired && mainnet && supported;
  const squad = useSquadron({ multisig }, { enabled });
  const vault = squad.data?.vaults.find(v => v.index === index);
  const balances = useAccountBalances({ multisig, vaultIndex: index }, { enabled: enabled && !!vault });
  const available = choices(balances.data ?? [], index, vault?.address ?? "", "request");
  const [sell, buy] = choosePair(available, args?.sellMint ?? null, args?.buyMint ?? null);
  const problem = expired ? stale : !mainnet ? "Swap drafts require mainnet." :
    !supported ? "This draft exceeds the 2% slippage limit. Start a new swap to choose your own." :
    squad.isError || balances.isError ? "Could not check the vault and its assets." :
    squad.isLoading ? null : !vault || vault.address !== vaultPda(multisig, index) ? "The requested vault is unavailable." :
    !balances.data ? null : selectionProblem(sell, buy, args.sellMint, args.buyMint) ||
      buy.receiveProblem || amountOf(args.sellAmount, sell).problem;
  const ready = !problem && args && draft && vault && balances.data && !squad.isLoading;
  const title = "Review swap draft";
  const pushed = usePushedScreen({ title, back: "/s/" + multisig + "/assets", backLabel: "Assets" });

  function adopt() {
    const location = window.location;
    if (!ready || !args || !vault || location.hash !== arrival.hash || location.search || location.pathname !== arrival.path ||
        !readDraft(location.hash, multisig, Date.now())) {
      setChanged(true);
      return;
    }
    apply({
      vault: String(index), from: args.sellMint, to: args.buyMint, text: args.sellAmount, slippage: bps,
      source: sourceKey(vault.address, sell, "mainnet-beta"),
    });
  }

  return <section className="swap swap-draft" data-testid="swap-draft">
    <KitStyles />
    <div className="swap-notice os-card">
      <div className="swap-row os-t-caption"><strong>Swap draft</strong>
        {!expired && <span>Expires in {Math.ceil((draft.expiresAt - now) / 1000)}s</span>}
      </div>
      {!pushed && <h1 className="os-t-page-title">{title}</h1>}
      {problem ? <p role="alert">{problem}</p> : ready && args && vault ?
        <>
          <dl className="swap-list">
            <div><dt>You sell</dt><dd>{args.sellAmount} {unit(sell.asset)}</dd></div>
            <div><dt>You receive</dt><dd>{unit(buy.asset)}</dd></div>
            <div><dt>Max slippage</dt><dd>{bpsText(bps)}{args.maxSlippageBps === undefined && " (default)"}</dd></div>
          </dl>
          <dl className="swap-keys">
            <div><dt>Squadron</dt><dd>{multisig}</dd></div>
            <div><dt>Vault {index}</dt><dd>{vault.address}</dd></div>
            <div><dt>Sell mint</dt><dd>{args.sellMint === "SOL" ? "Native SOL" : args.sellMint}</dd></div>
            {sell.account && <div><dt>Associated account</dt><dd>{sell.account.address}</dd></div>}
            <div><dt>Receive mint</dt><dd>{args.buyMint === "SOL" ? "Native SOL" : args.buyMint}</dd></div>
          </dl>
          <p className="os-t-caption">Check the addresses. You can edit these details and review a fresh quote before signing.</p>
          <Button onClick={adopt}>Use these details</Button>
        </> : <p role="status">Checking the vault and balances…</p>}
      <Button small onClick={() => apply()}>Start fresh</Button>
    </div>
  </section>;
}
