import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { fromRaw } from "@opensquadron/risk";
import { SolanaRpc } from "@opensquadron/solana";
import { DEFAULT_SLIPPAGE_BPS } from "@opensquadron/swap";
import { Button, KitStyles } from "@opensquadron/ui-web";
import { Link, navigate, shortAddress, useIdentity, useLocation, useOpenIdentity, useParams, usePushedScreen, useSettings } from "../../app/index.ts";
import { useAccountBalances, useSquadron } from "../../data/api/index.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import { VerdictChip } from "../intel/parts.tsx";
import { useClock } from "../intel/useChecks.ts";
import { showToast } from "../send/toast.ts";
import { amountOf, bpsText, choosePair, choices, quickAmount, QUOTE_LIFETIME, rate, selectionProblem, SLIPPAGES, sourceKey, spl, swapSelection, unit } from "./model.ts";
import type { Choice, SwapInput } from "./model.ts";
import { useMarket, useQuote } from "./hooks.ts";
import { Checks } from "./Checks.tsx";
import { ReviewSheet } from "./Review.tsx";
import { SellSource } from "./SellSource.tsx";
import { problem } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { pendingKey, receiptIssue, settle, swapReceipt } from "./submission.ts";
import type { Device } from "./submission.ts";
import { SwapDraft } from "./Draft.tsx";
import type { SwapPrefill } from "./Draft.tsx";
import "./swap.css";

function AssetPicker({ label, choice, options, select }: {
  label: string; choice: Choice; options: Choice[]; select: (mint: string) => void;
}) {
  const symbol = unit(choice.asset);
  return <label className="swap-picker">
    <span aria-hidden="true" className="swap-asset">
      {symbol === "SOL" ? <svg viewBox="0 0 24 24"><path d="M5 5h16l-3 3H2zm-3 6h16l3 3H5zm3 6h16l-3 3H2z" /></svg> :
        symbol === "USDC" ? "$" : symbol[0]}
    </span>
    <b>{symbol}</b>
    <svg className="swap-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    <select aria-label={label} value={choice.asset.mint} onChange={e => select(e.target.value)}>
      {options.map(o => <option value={o.asset.mint} key={o.asset.mint}>{unit(o.asset)}</option>)}
    </select>
  </label>;
}

function SwapForm({ multisig, search, initial, reset }: {
  multisig: string; search: string; initial?: SwapPrefill; reset: () => void;
}) {
  const selection = useMemo(() => swapSelection(search), [search]);
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const openIdentity = useOpenIdentity();
  const wallet = useWallet();
  const queryClient = useQueryClient();
  const creator = identity.mode === "wallet" ? identity.key : "";
  const now = useClock(1000);
  const squad = useSquadron({ multisig });
  const [index, setIndex] = useState(initial?.vault ?? selection.vault);
  const vault = index === null ? squad.data?.vaults[0] : squad.data?.vaults.find(v => String(v.index) === index);
  const vaultIndex = vault?.index ?? 0;
  const balances = useAccountBalances({ multisig, vaultIndex }, { enabled: !!vault });
  const list = useMemo(() => choices(balances.data ?? [], vaultIndex, vault?.address ?? ""),
    [balances.data, vaultIndex, vault?.address]);
  const [pin, setPin] = useState(selection.source);
  const [from, setFrom] = useState(initial?.from ?? selection.from);
  const [to, setTo] = useState(initial?.to ?? selection.to);
  const [sell, buy] = choosePair(list, from, to);
  const invalidSelection = selection.reason ?? (pin && selection.network !== settings.network
    ? "This associated account belongs to a different network. Switch to mainnet and reopen Assets."
    : index !== null && !vault && squad.data
    ? "The selected vault is unavailable in this squad."
    : balances.data && vault ? selectionProblem(sell, buy, from, to, pin) : null);
  // A portfolio refresh can reorder assets or remove an account. Never move a typed amount
  // onto another vault or token when the original selection disappears.
  const [draft, setDraft] = useState({ source: initial?.source ?? "", text: initial?.text ?? "" });
  const source = sourceKey(vault?.address ?? "", sell, settings.network);
  const amount = draft.source === source ? draft.text : "";
  useLayoutEffect(() => {
    if (balances.data && draft.text && draft.source !== source) setDraft({ source, text: "" });
  }, [balances.data, draft, source]);
  const setAmount = (text: string) => {
    if (text) {
      setIndex(String(vaultIndex));
      setFrom(sell.asset.mint);
      setTo(buy.asset.mint);
    }
    setDraft({ source, text });
  };
  const [slippage, setSlippage] = useState(initial?.slippage ?? DEFAULT_SLIPPAGE_BPS);
  const draftLimit = initial && !SLIPPAGES.includes(initial.slippage) ? initial.slippage : undefined;
  const [reviewing, setReviewing] = useState<Quote>();
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const receiptKey = pendingKey(multisig, creator);
  const [revision, setRevision] = useState(0);
  const refreshReceipt = () => setRevision(revision => revision + 1);
  const check = useRef<object | null>(null);
  const state = useMemo(() => creator && settings.network === "mainnet-beta" ? swapReceipt(receiptKey) : null,
    [receiptKey, creator, settings.network, revision]);
  const receipt = state?.kind === "pending" ? state.receipt : null;
  const issue = state ? receiptIssue(state) : "";
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === null || event.key === receiptKey) refreshReceipt();
    };
    window.addEventListener("storage", refresh);
    window.addEventListener("pageshow", refreshReceipt);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("pageshow", refreshReceipt);
    };
  }, [receiptKey]);

  const network = settings.network === "mainnet-beta";
  const device = useMemo<Device | null>(() => network && pair.ok
    ? { settings, rpc: new SolanaRpc([...pair.pair]), broadcast: createBroadcastPair(pair.pair) } : null, [network, pair, settings]);
  const parsed = amountOf(amount, sell);
  const input: SwapInput | null = !invalidSelection && !buy.receiveProblem && parsed.raw && vault && !squad.isError && balances.data && !balances.isError
    ? { multisig, vaultIndex, vault: vault.address, sell: sell.asset, sellBalance: sell.raw, sellAccount: sell.account,
      buy: buy.asset, raw: parsed.raw, slippage, draftSlippage: slippage === draftLimit ? draftLimit : undefined }
    : null;
  const response = useQuote(device?.rpc ?? null, input, !!reviewing);
  const quote = response.quote;
  const seconds = quote ? Math.ceil((quote.started + QUOTE_LIFETIME - now) / 1000) : 0;
  const market = useMarket(multisig, quote, now);
  const member = quote?.snapshot.members.find(m => m.key === creator);
  const readFailed = squad.isError || balances.isError;
  const loading = squad.isLoading || balances.isLoading;
  const held = fromRaw(sell.raw, sell.asset.decimals);
  const disclose = !!sell.account && (pin !== undefined || sell.totalRaw !== sell.raw);
  const heldAssets = list.filter(c => (c.totalRaw ?? c.raw) !== "0");
  const empty = !loading && !readFailed && !heldAssets.length && !sell.sourceProblem;
  const ready = !!quote && !!input && !response.loading && seconds > 0 && !readFailed && !market.loading && !market.blocked;
  const denied = creator && quote && (!member?.initiate || !wallet.signTransaction);
  const setPair = (a: string, b: string) => {
    setAmount("");
    setPin(undefined);
    setFrom(a);
    setTo(b);
  };
  const flip = () => setPair(buy.asset.mint, sell.asset.mint);
  const choose = (mint: string, sellSide: boolean) => {
    const chosen = list.find(c => c.asset.mint === mint);
    if (!chosen) return;
    if (spl(chosen.asset) === spl(sellSide ? buy.asset : sell.asset)) flip();
    else if (sellSide) setPair(mint, buy.asset.mint);
    else setTo(mint);
  };
  const created = (n: string) => {
    showToast(`Proposal #${n} created`);
    void queryClient.invalidateQueries({ predicate: query => ["useProposals", "useSquadron", "useOverview"].includes(String(query.queryKey[3])) });
    navigate(`/s/${multisig}/proposals/${n}`);
  };
  const settleAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setChecking(false);
    setNotice("");
    return () => {
      check.current = null;
      settleAbort.current?.abort();
    };
  }, [receiptKey, device]);
  const checkReceipt = async () => {
    if (!receipt || !device || check.current) return;
    const attempt = {};
    check.current = attempt;
    settleAbort.current?.abort();
    const abort = new AbortController();
    settleAbort.current = abort;
    setChecking(true);
    setNotice("");
    try {
      const n = await settle(device, receiptKey, receipt, abort.signal);
      if (check.current !== attempt) return;
      if (n) created(n);
      else setNotice("Confirmation is still pending. Check again before proposing another swap.");
    } catch (error) {
      if (check.current === attempt) setNotice(problem(error));
    } finally {
      if (check.current === attempt) {
        check.current = null;
        refreshReceipt();
        setChecking(false);
      }
    }
  };
  const pushed = usePushedScreen({ title: "Swap", back: `/s/${multisig}/assets`, backLabel: "Assets" });

  return <div className="swap" data-testid="swap">
    <KitStyles />
    <div className="swap-heading">
      {!pushed && <h1 className="os-t-page-title">Swap</h1>}
      {vault && !invalidSelection && <label className="swap-vault os-t-label">
        <span>From</span>
        <select aria-label="From vault" value={vault.index} onChange={e => {
          setIndex(e.target.value); setAmount(""); setPin(undefined); setFrom(null); setTo(null);
        }}>
          {squad.data?.vaults.map(v => <option key={v.index} value={v.index}>
            {v.name || `Vault ${v.index}`} · {shortAddress(v.address)}
          </option>)}
        </select>
      </label>}
    </div>
    {initial && <div className="swap-row swap-assistant os-t-caption">
      <span>From a swap draft. You can edit these details.</span>
      <Button small onClick={reset}>Start fresh</Button>
    </div>}
    {issue && <section role="alert" className="swap-notice" data-testid="swap-recovery-error">
      <p>{issue}</p>
      <a className="os-btn os-btn--secondary" href={`/s/${encodeURIComponent(multisig)}/proposals?tab=active`}
        target="_blank" rel="noopener noreferrer">Open proposals in a new tab</a>
      <Button onClick={refreshReceipt}>Read receipt again</Button>
    </section>}
    {receipt && device && <section className="swap-notice" role="status">
      <strong>Proposal #{receipt.index} is awaiting confirmation.</strong>
      <p className="os-t-caption">{receipt.signature}</p>
      <Button onClick={() => void checkReceipt()} disabled={checking}>{checking ? "Checking…" : "Check status"}</Button>
    </section>}
    {notice && <p role="status" className="swap-notice">{notice}</p>}
    {loading ? <p role="status">Reading vault balances…</p> : invalidSelection && !readFailed ?
      <section className="swap-notice" role="alert" data-testid="swap-selection-error">
        <strong>{invalidSelection}</strong>
        <p>Choose a vault and assets to start a new swap.</p>
        <Button small onClick={() => navigate(`/s/${multisig}/swap`)}>Start a new swap</Button>
        <Link to={`/s/${multisig}/assets`}>View assets</Link>
      </section> : readFailed || !vault ?
      <div className="swap-notice" role="alert">Could not verify this vault and its accounts. Refresh balances.
        <Button small onClick={() => void (squad.isError || !vault ? squad.refetch() : balances.refetch())}>Try again</Button>
      </div> : empty ? <section className="swap-notice">
        <p>This vault has no assets to swap.</p><Link to={`/s/${multisig}/assets`}>View assets</Link>
      </section> :
      <div className="swap-grid">
        <section className="swap-form" aria-label="Swap amounts">
          <div className="swap-amounts">
            <div className="swap-panel swap-sale">
              <div className="swap-row">
                <label className="os-t-label" htmlFor="swap-input">You sell</label>
                <span className="os-t-caption">{sell.sourceProblem ? "Unavailable" :
                  (sell.account ? "Available " : "Balance ") + held + " " + unit(sell.asset)}</span>
              </div>
              <div className="swap-row swap-value">
                <input id="swap-input" type="text" placeholder="0" inputMode="decimal" autoComplete="off" spellCheck={false}
                  className="os-t-display" aria-invalid={!!parsed.problem}
                  aria-describedby={[disclose && "swap-source", parsed.problem && "swap-error"].filter(Boolean).join(" ") || undefined}
                  value={amount} onChange={e => setAmount(e.target.value)} />
                <AssetPicker label="Sell asset" choice={sell} options={heldAssets.includes(sell) ? heldAssets : [sell, ...heldAssets]}
                  select={mint => choose(mint, true)} />
              </div>
              <div className="swap-quick">
                {(["25", "50", "100"] as const).map(share => <button type="button" key={share} disabled={sell.raw === "0"}
                  onClick={() => setAmount(quickAmount(sell, buy, share))}>{share === "100" ? "Max" : share + "%"}</button>)}
              </div>
              {disclose && <SellSource account={sell.account!} balance={sell.raw} asset={sell.asset} />}
              {parsed.problem && <p className="swap-error os-t-caption" role="alert" id="swap-error">{parsed.problem}</p>}
              {sell.sourceProblem && <Button small disabled={balances.isFetching} onClick={() => void balances.refetch()}>
                Refresh balances
              </Button>}
            </div>
            <button type="button" aria-label="Switch assets" className="swap-flip" onClick={flip}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 20V4m-4 4 4-4 4 4m6-4v16m-4-4 4 4 4-4" /></svg>
            </button>
            <div className="swap-panel swap-buy">
              <p className="os-t-label">You receive</p>
              <div className="swap-row swap-value">
                <output className="os-t-display" aria-label="Estimated amount" data-long={quote && quote.action.buy.decimals > 5 ? "" : undefined}>
                  {quote ? fromRaw(quote.built.quotedOutRaw, buy.asset.decimals) : "—"}
                </output>
                <AssetPicker label="Buy asset" choice={buy} options={list.filter(c => spl(c.asset) !== spl(sell.asset))}
                  select={mint => choose(mint, false)} />
              </div>
              {buy.receiveProblem ? <p className="swap-error os-t-caption" role="alert">{buy.receiveProblem}</p> :
                <p className="os-t-caption">{quote ? rate(quote.input, quote.built.quotedOutRaw) :
                  response.loading ? "Getting a Jupiter quote…" : "Estimated at the current rate"}</p>}
            </div>
          </div>
          <fieldset className="swap-slippage">
            <legend className="os-t-label">Slippage tolerance</legend>
            <div>{(draftLimit === undefined ? SLIPPAGES : [draftLimit, ...SLIPPAGES]).map(bps =>
              <label key={bps} className="os-t-label" data-draft={bps === draftLimit || undefined}
                data-high={bps > DEFAULT_SLIPPAGE_BPS || undefined}>
                <input type="radio" name="slippage" value={bps} checked={bps === slippage} onChange={() => setSlippage(bps)} />
                <span>{bps === draftLimit && "Draft · "}{bpsText(bps)}</span>
              </label>)}</div>
          </fieldset>
          <p className="os-t-caption swap-hint">{slippage > DEFAULT_SLIPPAGE_BPS
            ? "Higher slippage lowers the minimum your vault can receive."
            : "If the rate falls below your minimum, the swap will fail at execution."}</p>
        </section>

        <aside className="swap-panel swap-summary" aria-label="Quote and checks">
          {!device ? <div className="swap-empty">
            <h2 className="os-t-heading">{network ? "Two RPC endpoints required" : "Mainnet only"}</h2>
            <p>{network ? "Add a second independent RPC to verify vault accounts." : "Jupiter swaps are available on Solana mainnet."}</p>
            <Link to="/settings">Open settings</Link>
          </div> : response.error ? <div className="swap-empty" role="alert">
            <h2 className="os-t-heading">Swap unavailable</h2>
            <p>{response.error}</p>
            <Button onClick={response.refresh} wide>Refresh quote</Button>
          </div> : quote ? <Checks quote={quote} checks={market} seconds={seconds} now={now} refresh={response.refresh} loading={response.loading} />
            : <div className="swap-empty">
              <h2 className="os-t-heading">Minimum received</h2>
              <p role="status">{response.loading ? "Checking the route and the minimum…" :
                "Enter an amount to see the Jupiter route, fees and minimum output."}</p>
            </div>}
          {device && !response.error && !receipt && !issue && <div className="swap-action">
            {quote && <div className="swap-dock-min os-t-caption">
              {market.loading ? <span>Checking…</span> : <VerdictChip verdict={market.verdict} />}
              <strong>{quote.action.minBuyAmount} {unit(buy.asset)} min</strong>
            </div>}
            {denied && <p className="swap-note os-t-caption">{member?.initiate ? "This wallet cannot sign transactions." : "This key cannot propose."}</p>}
            {!creator || denied ? <Button tone="primary" wide onClick={openIdentity}>
              {creator ? "Change wallet" : "Connect wallet"}
            </Button> : <Button tone="primary" wide disabled={!ready} onClick={() => ready && setReviewing(quote)}>
              Review proposal
            </Button>}
            <p className="swap-centre os-t-caption">{identity.mode === "wallet"
              ? `${identity.walletName} · ${shortAddress(creator)}` : "A member wallet is needed to propose."}</p>
          </div>}
        </aside>
      </div>}
    {reviewing && device && <ReviewSheet quote={reviewing} active={!!input && reviewing === quote} creator={creator} device={device} checks={market} now={now}
      close={() => { setReviewing(undefined); void balances.refetch(); response.refresh(); }}
      pending={refreshReceipt} created={created} />}
  </div>;
}

function Composer({ multisig, search, hash, mainnet }: {
  multisig: string; search: string; hash: string; mainnet: boolean;
}) {
  const [initial, setInitial] = useState<SwapPrefill>();
  useEffect(() => { if (hash) setInitial(undefined); }, [hash]);
  if (hash) return <SwapDraft multisig={multisig} hash={hash} search={search} mainnet={mainnet}
    apply={details => {
      setInitial(details);
      navigate("/s/" + multisig + "/swap", { replace: true });
    }} />;
  return <SwapForm key={initial ? "assistant" : "new"} multisig={multisig} search={search}
    initial={initial} reset={() => setInitial(undefined)} />;
}

export function SwapScreen() {
  const { multisig = "" } = useParams();
  const { search, hash } = useLocation();
  const { settings } = useSettings();
  return <Composer key={settings.network + multisig + search} multisig={multisig} search={search} hash={hash}
    mainnet={settings.network === "mainnet-beta"} />;
}
