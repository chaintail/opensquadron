import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isAddress, Link, navigate, useLocation, useSettings } from "../../app/index.ts";
import { NAMES, millis } from "../../data/market/prices.ts";
import { ATTRIBUTION_LINE, ATTRIBUTION_URL } from "../market/attribution.ts";
import { dollars, largestPool, percent, readReport, shock } from "./report.ts";
import "./report.css";

// Public mainnet vault documented in proof/ven02.json.
const vault = "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE";
const href = (owner: string) => "/intelligence?owner=" + encodeURIComponent(owner);
const time = (ms: number) => new Date(ms).toLocaleString();
type Snapshot = Awaited<ReturnType<typeof readReport>>;

function Liquidity({mint, server, value}: {mint: string; server: string; value: string}) {
  const pool = useQuery({
    queryKey: ["intelligence-pool", server, mint],
    queryFn: async ({signal}) => (await largestPool(mint, server, signal)) ?? null,
    retry: false, staleTime: 60_000, enabled: Boolean(server),
  });
  const p = pool.data;
  return <section className="os-card iq-box">
    <h2 className="os-t-heading">Largest reported pool</h2>
    {p ? <>
      <strong className="os-t-figure">{dollars(p.reserveUsd)}</strong>
      <span>{p.dex} · {dollars(p.volume24hUsd)} in 24h volume</span>
      <span>Holding value equals {percent(value, p.reserveUsd)}% of pool reserves.</span>
      <small>{NAMES[p.source]} · {time(p.observedAt)}. Reserves include both sides of the pool. This ratio cannot predict sale proceeds.</small>
    </> : <p>{server && pool.isPending ? "Checking liquidity…" : "No pool data available. Exit liquidity is unknown."}</p>}
  </section>;
}

function Report({data, server}: {data: Snapshot; server: string}) {
  const [selected, select] = useState("");
  const [drop, setDrop] = useState(30);
  const {rows, total} = data;
  const priced = rows.filter(r => r.value !== null);
  const focus = priced.find(r => r.mint === selected) ?? priced[0];
  if (!rows.length) return <p role="status">No SOL or token balances found. For Squads, paste the vault address instead of the multisig.</p>;
  const scenario = focus?.value ? shock(total, focus.value, drop) : null;
  return <>
    <div className="iq-grid">
      <section className="os-card iq-box">
        <span>Priced holdings · USD</span>
        <strong className="os-t-page-title">{priced.length ? dollars(total) : "Unavailable"}</strong>
        <span>{priced.length} of {rows.length} assets priced</span>
        {priced.length < rows.length && <small>Missing, stale and nonpositive quotes are excluded from totals and scenarios.</small>}
      </section>
      {focus?.value && scenario && <>
        <section className="os-card iq-box">
          <h2 className="os-t-heading">If {focus.name} falls {drop}%</h2>
          <strong className="os-t-figure">{dollars(scenario.remaining)} left</strong>
          <span>{dollars(scenario.loss)} decline with other prices held flat</span>
          <input type="range" aria-label="Price decline in percent" min="0" max="100" step="5" value={drop} onChange={e => setDrop(e.target.valueAsNumber)}/>
        </section>
        <Liquidity mint={focus.mint} server={server} value={focus.value}/>
      </>}
    </div>
    <section className="os-card iq-box">
      <h2 className="os-t-heading">Portfolio concentration</h2>
      {focus && <small>Select a priced asset to explore its downside and pool reserves.</small>}
      {rows.map(row => {
        const weight = row.value ? percent(row.value, total) : null;
        return <div className="iq-line" key={row.mint}>
          <button type="button" disabled={!row.value} aria-pressed={focus?.mint === row.mint} onClick={() => select(row.mint)}>
            <span><b>{row.name}</b> · {row.amount}</span>
            <b>{row.value ? dollars(row.value) : "Unpriced"}</b>
            {weight && <><span className="iq-track"><span style={{width: weight + "%"}}/></span><span>{weight}%</span></>}
          </button>
          <small>{row.quote ? NAMES[row.quote.source] + " · " + time(millis(row.quote)) : "No quote"}
            {row.mint !== "SOL" && <> · <a href={"https://solscan.io/token/" + row.mint} target="_blank" rel="noreferrer">{row.mint}</a></>}</small>
        </div>;
      })}
    </section>
    <small>Snapshot taken {time(data.at)}. Values cover native SOL and directly held token balances only. Borrowing, staking positions and derivatives are excluded. Shared links load fresh readings.</small>
    <a href={ATTRIBUTION_URL} target="_blank" rel="noreferrer">{ATTRIBUTION_LINE}</a>
  </>;
}

function Lookup({owner}: {owner: string}) {
  const {settings, readEndpoint} = useSettings();
  const [invalid, setInvalid] = useState(false);
  const [copy, setCopy] = useState("Copy report link");
  const mainnet = settings.network === "mainnet-beta";
  const valid = isAddress(owner);
  const report = useQuery({
    queryKey: ["intelligence", owner, readEndpoint, settings.serverUrl],
    queryFn: ({signal}) => readReport(owner, readEndpoint, settings.serverUrl, AbortSignal.any([signal,AbortSignal.timeout(30_000)])),
    enabled: valid && mainnet, retry: false, refetchOnWindowFocus: false,
  });
  if (!mainnet) return <p>Switch to Solana mainnet in Settings to use public market prices.</p>;
  return <>
    <form className="iq-form" onSubmit={e => {
      e.preventDefault();
      const value = String(new FormData(e.currentTarget).get("owner")).trim();
      setInvalid(!isAddress(value));
      if (isAddress(value)) {
        if (value === owner) void report.refetch();
        else navigate(href(value));
      }
    }}>
      <input name="owner" aria-label="Solana wallet or vault address" autoComplete="off" spellCheck={false}
        placeholder="Public wallet or vault address" defaultValue={owner} required/>
      <button className="os-btn os-btn--primary">Analyze</button>
    </form>
    {(invalid || (owner && !valid)) && <p role="alert">Enter a valid Solana public address.</p>}
    {!valid && <Link to={href(vault)}>Explore the OpenSquadron mainnet vault →</Link>}
    {valid && <div className="iq-actions">
      <span>Solana mainnet</span>
      <button type="button" className="os-btn os-btn--secondary os-btn--small" onClick={async () => {
        try { await navigator.clipboard.writeText(new URL(href(owner),location.origin).href); setCopy("Link copied"); }
        catch { setCopy("Copy the address bar link"); }
      }}>{copy}</button>
      <button type="button" className="os-btn os-btn--secondary os-btn--small" disabled={report.isFetching} onClick={() => void report.refetch()}>Refresh</button>
    </div>}
    {valid && report.isFetching && <p role="status">Reading balances and market prices…</p>}
    {valid && report.isError && <p role="alert">Couldn’t load this report. Check your RPC connection and try Refresh.</p>}
    {valid && report.data && !report.isError && <Report data={report.data} server={settings.serverUrl}/>}
  </>;
}
export default function Intelligence() {
  const owner = new URLSearchParams(useLocation().search).get("owner") ?? "";
  return <div className="iq-page os-t-body">
    <div>
      <span className="os-t-label">OpenSquadron Intelligence</span>
      <h1 className="os-t-page-title">Treasury exposure</h1>
      <p>See where value is concentrated and model a price drop. No wallet connection needed.</p>
    </div>
    <Lookup key={owner} owner={owner}/>
  </div>;
}
