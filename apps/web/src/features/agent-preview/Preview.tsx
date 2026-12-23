import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fromRaw, quantize } from "@opensquadron/risk";
import { usd } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { NAMES } from "../../data/market/prices.ts";
import { receipts } from "./receipts.ts";
import { decide, observe } from "./decision.ts";
import "../agents/agents.css";
import "./preview.css";

const money = (v: string) => usd(v, "halfEven");
const stamp = (n: number) => new Date(n).toLocaleTimeString();

function Policy({title, value, min, max, step, change, unit}: {
  title: string; value: number; min: number; max: number; step: number; change: (n: number) => void; unit: string;
}) {
  return <label className="ag-stack ag-tight">
    <span className="ag-line">{title}<strong>{value}{unit}</strong></span>
    <input aria-label={title} type="range" min={min} max={max} step={step} value={value}
      onChange={e => change(e.target.valueAsNumber)} />
  </label>;
}

export default function Preview() {
  const {settings} = useSettings();
  const server = settings.network === "mainnet-beta" ? settings.serverUrl : "";
  const [proof, setProof] = useState(true);
  const [limit,setLimit] = useState(45);
  const [impact,setImpact] = useState(10);
  const [tick,setTick] = useState(Date.now);
  useEffect(() => {
    if (proof) return;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [proof]);
  const feed = useQuery({
    queryKey: ["agent-preview",server], enabled: !!server && !proof, retry: false,
    queryFn: ({signal}) => observe(server, signal),
    // Sizing stops on readings older than 60 seconds, so read again before they expire.
    refetchInterval: 10_000,
  });
  const model = feed.data && !feed.isError ? decide(feed.data, limit, impact, Math.max(tick,feed.dataUpdatedAt)) : null;
  const result = model && !("stop" in model) ? model : null;
  const sale = result?.sale;
  return <article className="ag-page ag-stack ap">
    <header className="ag-line">
      <div><span className="os-t-label ag-muted">Treasury agent · Squads v4</span>
        <h1 className="os-t-page-title">{proof ? "Agents draft. Humans vote and execute." : "Simulate a proposal"}</h1></div>
      <nav className="ag-tabs" aria-label="Agent walkthrough">
        <button type="button" aria-pressed={proof} onClick={() => setProof(true)}>Mainnet proof</button>
        <button type="button" aria-pressed={!proof} onClick={() => setProof(false)}>Simulator</button>
      </nav>
    </header>
    {proof ? <Evidence/> : <>
    <div className="ag-line">
      <p>Example balances · Live Jupiter and DexScreener data · No wallet required</p>
      <button type="button" className="os-btn os-btn--secondary os-btn--small" disabled={!server || feed.isFetching}
        onClick={() => void feed.refetch()}>{feed.isFetching ? "Checking…" : "Refresh market"}</button>
    </div>
    <div className="ap-grid">
      <section className="os-card ag-card ap-policy">
        <h2 className="os-t-heading">Example vault</h2>
        <strong className="os-t-figure">1,000 SOL + 25,000 USDC</strong>
        <small>{result ? money(result.navUsd) + " at current prices" : "Valuation pending"}</small>
        <Policy title="Maximum SOL exposure" value={limit} min={5} max={95} step={5} change={setLimit} unit="%"/>
        <Policy title="Maximum pool impact" value={impact} min={1} max={50} step={1} change={setImpact} unit=" bps"/>
        <small>100 bps = 1%. This estimate covers the direct pools below. A routed swap may find more liquidity.</small>
      </section>
      <section className="os-card ag-card ap-decision" aria-live="polite">
        {!result ? <><h2 className="os-t-heading">No trade sized</h2><p>{!server ? "Choose mainnet and configure the market server in Settings."
          : feed.isError ? "Market data unavailable. The agent will check again automatically."
          : model && "stop" in model ? model.stop : "Checking prices and pool depth…"}</p></> : <>
          <div className="ag-line"><h2 className="os-t-heading">SOL exposure</h2>
            <span className={"ag-badge " + (sale ? "ap-breach" : "ag-ok")}>{sale ? "Over limit" : "Within limit"}</span></div>
          <div className="os-t-display">{result.share}%</div>
          <div className="ap-bar" aria-hidden="true"><div style={{width:result.share+"%"}}/><i style={{left:limit+"%"}}/></div>
          <small>Policy limit · {limit}%{sale && result.share === String(limit) ? " · over by less than 0.01 percentage points" : ""}</small>
          {sale ? <>
            <div className="ag-line"><strong>Sell SOL for USDC</strong><span>Step 1 of {sale.tranches}</span></div>
            <strong className="os-t-figure">{fromRaw(sale.sellAmount,9)} SOL</strong>
            <p>Minimum {fromRaw(sale.minBuyAmount,6)} USDC · 0.5% slippage allowance</p>
            <small>Estimated impact · {quantize(sale.poolImpactBps, {places:2, rounding:"ceil"})} bps. {sale.tranches > 1 ? "Recheck prices and the vault before each further sale." : "One sale fits the impact limit."}</small>
          </> : <p>Hold the current balance. The agent has no reason to sell under this rule.</p>}
        </>}
      </section>
    </div>
    {result && <section className="os-card ag-card">
      <div className="ag-line"><h2 className="os-t-heading">Market evidence</h2><small data-testid="preview-source">Prices from {[...new Set([result.sol, result.cash].map(r => NAMES[r.source]))].join(" and ")} · Pools from DexScreener</small></div>
      <dl className="ap-evidence">
        <div><dt>SOL</dt><dd>{money(result.sol.value)}</dd><small>{stamp(result.sol.sourceAt ?? result.sol.observedAt)}</small></div>
        <div><dt>USDC</dt><dd>${quantize(result.cash.value,{places:5,rounding:"halfEven"})}</dd><small>{stamp(result.cash.sourceAt ?? result.cash.observedAt)}</small></div>
        <div><dt>Estimated SOL-side reserve</dt><dd>{money(result.reserve)}</dd><small>{result.pools.length} direct SOL / USDC pools</small></div>
      </dl>
      <details><summary>How the estimate works</summary>
        <p>The agent models half of each reported pool’s dollar reserves as SOL liquidity, then estimates price impact with a constant-product curve. Actual routes, fees and concentrated liquidity can change proceeds. Readings older than one minute pause sizing.</p>
        {result.pools.map(p => <div key={p.pool} className="ag-line"><a href={"https://solscan.io/account/"+p.pool} target="_blank" rel="noreferrer">{p.dex} ↗</a><span>{money(p.reserveUsd)} · {stamp(p.observedAt)}</span></div>)}
      </details>
    </section>}
    </>}
    <footer className="ag-line">
      <p>This walkthrough cannot submit transactions.</p>
      <a href="https://github.com/chaintail/opensquadron#the-agent-key" target="_blank" rel="noreferrer">Permission proof ↗</a>
      <Link to="/squadrons">Open a squadron →</Link>
    </footer>
  </article>;
}

function Evidence() {
  return <>
    <p>Jupiter supplies prices and DexScreener supplies pool liquidity for the draft. Squads enforces the agent’s permissions on chain.</p>
    <div className="ap-grid">
      <Run title="Can the agent vote or execute?" denied rows={receipts.slice(4)}>
        We tried to vote and execute with the agent’s key. Squads rejected both attempts with error 6004 (Unauthorized).
      </Run>
      <Run title="How a proposal passed" rows={receipts.slice(0,4)}>
        In a separate run, our test script used the agent’s key to propose a Jupiter hedge. Two members approved it. One executed after the time lock.
      </Run>
    </div>
    <small>Solana mainnet · 4 December 2026 · Open any transaction on Solscan to inspect the signatures.</small>
  </>;
}

function Run({title, denied, rows, children}: {
  title: string;
  denied?: boolean;
  rows: readonly (typeof receipts)[number][];
  children: string;
}) {
  return <section className="os-card ag-card">
    <span className={"ag-badge " + (denied ? "ap-breach" : "ag-ok")}>{denied ? "Denied" : "Executed"}</span>
    <h2 className="os-t-heading">{title}</h2>
    <p>{children}</p>
    {rows.map(([label, signature, at]) =>
      <a className="ag-line ap-receipt" key={signature} href={"https://solscan.io/tx/" + signature}
        target="_blank" rel="noreferrer" aria-label={label + " on Solscan, opens in a new tab"}>
        <span><small>{new Date(at * 1000).toISOString().slice(11,19)} UTC</small><strong>{label}</strong></span>
        <span className="os-t-mono-small">{signature.slice(0,5)}…{signature.slice(-4)} ↗</span>
      </a>)}
  </section>;
}
