import { useEffect, useState } from "react";
import type { SquadronOverview } from "@opensquadron/contracts";
import { Button, Glyph, MoneyDisplay, SourceChip, ToneTag, clock } from "@opensquadron/ui-web";
import { Link, ReadErrorText, readWait, shortAddress, useIdentity, useStickyParams } from "../../app/index.ts";
import { useOverview } from "../../data/api/index.ts";
import { PRICE_FRESH_MS } from "../../data/market/prices.ts";
import { SavedCreation } from "../squadrons/SavedCreation.tsx";
import { recentPendingSummary } from "../squadrons/pendingSummary.ts";
import { UnavailableSquadrons } from "../squadrons/UnavailableSquadrons.tsx";
import { DiscoveryCoverage, useKeySquadrons } from "../squadrons/DiscoveryCoverage.tsx";
import { useBook } from "../squadrons/useBook.ts";
import { readLinks } from "./links.ts";
import { featuredAddress, homeTarget, treasuryFacts } from "./model.ts";
import type { HomeTarget } from "./model.ts";
import { PaymentExample } from "./PaymentExample.tsx";
import "./landing.css";

const links = readLinks({
  VITE_LANDING_SQUADRON: import.meta.env.VITE_LANDING_SQUADRON,
  VITE_REPO_URL: import.meta.env.VITE_REPO_URL,
  VITE_APK_URL: import.meta.env.VITE_APK_URL,
});

/** Three keys converging on a shared vault. Decorative, never an approval status. */
function VaultArt() {
  return (
    <svg viewBox="0 0 264 200" className="lp-art" aria-hidden="true" fill="none" stroke="currentColor" strokeLinejoin="round">
      <g opacity=".2">
        <ellipse cx="132" cy="136" rx="127" ry="59" />
        <ellipse cx="132" cy="136" rx="107" ry="49" />
        <path d="M14 79 250 193M250 79 14 193" strokeDasharray="3 4" />
      </g>
      <g strokeWidth="1.5">
        <path d="m52 118 80 39 80-39v16l-80 39-80-39z" fill="var(--color-surface-raised)" />
        <path d="m132 157 80-39v16l-80 39z" fill="currentColor" />
        <path d="m52 118 80-39 80 39-80 39z" fill="var(--color-surface-raised)" />
        <path d="m52 98 80 39 80-39v16l-80 39-80-39z" fill="currentColor" />
        <path d="m52 98 80-39 80 39-80 39z" fill="var(--color-surface-raised)" />
        <path d="m52 98 80-39 80 39-80 39z" fill="var(--color-you-wash)" />
        <path d="m58 106 68 33" stroke="var(--color-surface-raised)" strokeDasharray="2 4" />
        <ellipse cx="132" cy="99" rx="24" ry="12" fill="var(--color-surface-raised)" />
        <path d="m132 92 12 12-12-3-12 3z" fill="currentColor" />
        <path d="M132 26v52M66 53v14l40 19M198 53v14l-40 19" strokeDasharray="3 3" />
        {[{x: 66, y: 44}, {x: 132, y: 17}, {x: 198, y: 44}].map(({ x, y }) => (
          <g key={x} transform={`translate(${x} ${y})`}>
            <circle r="16" fill="var(--color-surface-raised)" />
            <circle cx="-4" cy="-1" r="3.5" />
            <path d="M0-1h8v4M4-1v3" />
          </g>
        ))}
      </g>
    </svg>
  );
}

function Welcome() {
  return (
    <section className="lp-feature lp-welcome os-card" aria-labelledby="lp-title" data-testid="landing-welcome">
      <div className="lp-intro">
        <h1 className="os-t-page-title" id="lp-title">Open a Solana multisig</h1>
        <p className="os-t-body os-muted">Add a Squads v4 address or link to watch balances and proposals without signing.</p>
        <Link to="/squadrons" className="os-btn os-btn--primary" data-testid="landing-add">
          Add a squadron <Glyph name="right" />
        </Link>
      </div>
      <VaultArt />
    </section>
  );
}

function Alternatives({ returning, connected, matches }: { returning: boolean; connected: boolean; matches: number }) {
  return (
    <nav className="lp-options" aria-label="Squadron options">
      {returning ? (
        <Link to="/squadrons" className="os-card lp-choice" data-testid="landing-switch">
          <span className="lp-icon"><Glyph name="updown" /></span>
          <span><strong className="os-t-label">Switch squadrons</strong><span className="os-t-body-small os-muted">
            {matches > 1 ? `View ${matches} matches or add by address.` : "Choose another or add by address."}
          </span></span>
          <Glyph name="right" />
        </Link>
      ) : !connected ? (
        <Link to="/connect" className="os-card lp-choice" data-testid="landing-connect">
          <span className="lp-icon"><Glyph name="wallet" /></span>
          <span><strong className="os-t-label">Find with wallet</strong><span className="os-t-body-small os-muted">Connect to find your squadrons.</span></span>
          <Glyph name="right" />
        </Link>
      ) : null}
      <SavedCreation>{saved => (
        <Link to="/create" className="os-card lp-choice" data-testid={saved ? "landing-resume-create" : "landing-create"}>
          <span className="lp-icon"><Glyph name={saved ? "clock" : "plus"} /></span>
          <span>
            <strong className="os-t-label">{saved?.title ?? "Create a squadron"}</strong>
            <span className="os-t-body-small os-muted">{saved?.detail ?? "Choose members and set approvals."}</span>
          </span>
          <Glyph name="right" />
        </Link>
      )}</SavedCreation>
    </nav>
  );
}

function Problem({ failure, text, retry, stale = false }: {
  failure: ReturnType<typeof readWait>;
  text: string;
  retry: () => void;
  stale?: boolean;
}) {
  return (
    <div className="lp-notice os-t-body-small" role="alert" data-testid={stale ? "landing-stale" : "landing-error"}>
      <span>
        {stale ? "Showing the last available values. " : null}
        <ReadErrorText error={failure.error} retrying={failure.retrying} fallback={text} />
      </span>
      {failure.retrying ? null : <Button small tone="secondary" onClick={retry}>Try again</Button>}
    </div>
  );
}

function Summary({ data }: { data: SquadronOverview }) {
  const [tick, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const now = Math.max(tick, Date.now());
  const { valuation, voters, price } = treasuryFacts(data, now);
  return (
    <div className="lp-summary">
      <div className="lp-line os-t-body-small os-muted">
        <span>{valuation === "partial" ? "Priced holdings only" : "Net asset value"}</span>
        {price ? <SourceChip reading={price} now={now} freshMs={PRICE_FRESH_MS[price.source]} testId="landing-source" /> : null}
      </div>
      {valuation === "unavailable" ? (
        <p className="os-t-heading">Prices unavailable</p>
      ) : (
        <MoneyDisplay value={data.navUsd} rounding="halfEven" testId="landing-nav" />
      )}
      <div className="lp-line os-t-body-small os-muted">
        <span data-testid="landing-rule">{data.snapshot.threshold} of {voters} votes required</span>
        <span>Updated {clock(data.observedAt, now)}</span>
      </div>
    </div>
  );
}

const LABELS = { recent: "Last opened", saved: "Saved squadron", found: "Squadron for this key", featured: "Featured squadron" };

function Treasury({ target }: { target: HomeTarget }) {
  const { identity } = useIdentity();
  const { multisig, kind, name } = target;
  const overview = useOverview({ multisig });
  const failure = readWait(overview);
  const data = overview.data?.snapshot.multisig === multisig ? overview.data : undefined;
  const recent = data && !failure.failed ? recentPendingSummary(data) : undefined;
  const watchOnly = identity.mode !== "wallet" || (data && !data.snapshot.members.some((member) => member.key === identity.key));
  const Title = kind === "featured" ? "h2" : "h1";
  const short = shortAddress(multisig);
  return (
    <section className="lp-feature lp-treasury os-card" aria-labelledby="lp-squadron" data-testid="landing-hero">
      <div>
        <div className="lp-line os-t-body-small os-muted">
          <span>{LABELS[kind]}</span>
          {watchOnly ? <ToneTag tone="muted" testId="landing-watch-only">Watch only</ToneTag> : null}
        </div>
        <Title className="os-t-page-title" id="lp-squadron" title={multisig}>
          <bdi>{name || short}</bdi>
          {name ? <span className="os-t-mono os-muted" dir="ltr">{short}</span> : null}
        </Title>
      </div>
      {failure.failed || (overview.data && !data) ? (
        <Problem
          failure={failure}
          text={data ? "Treasury refresh failed." : "Couldn’t load treasury data."}
          retry={() => void overview.refetch()}
          stale={Boolean(data)}
        />
      ) : !data ? (
        <p role="status" className="os-t-body os-muted">Loading treasury…</p>
      ) : null}
      {data ? <Summary data={data} /> : null}
      {recent ? (
        <p className="os-t-body-small os-muted" id="lp-pending-scope">{recent}. Older proposals may still be open.</p>
      ) : null}
      <div className="lp-actions">
        <Link to={`/s/${multisig}`} className={`os-btn os-btn--${kind === "featured" ? "line" : "primary"}`} data-testid="landing-overview">
          Open overview <Glyph name="right" />
        </Link>
        {data ? (
          <Link to={`/s/${multisig}/proposals`} className="os-btn os-btn--quiet" data-testid="landing-proposals"
            aria-describedby={recent ? "lp-pending-scope" : undefined}>
            {failure.failed || recent || data.pendingCount === 0 ? "View proposals" : `${data.pendingCount} pending proposal${data.pendingCount === 1 ? "" : "s"}`}
          </Link>
        ) : null}
      </div>
    </section>
  );
}

export function Landing() {
  const { identity } = useIdentity();
  const { book, network } = useBook();
  const { multisig } = useStickyParams();
  const featured = featuredAddress(links.squadron, network);
  // The overview can load directly from a saved address, even if key discovery is offline.
  const discover = !book.added.some((key) => !book.archived.includes(key)) && (!featured || identity.mode !== "none");
  const list = useKeySquadrons(discover);
  const failure = readWait(list);
  const available = discover && !failure.failed;
  const missing = available ? list.unavailable.filter(key => !book.archived.includes(key)) : [];
  const matches = available && list.search ? list.data?.filter(item => !book.archived.includes(item.multisig)).length ?? 0 : 0;
  const configured = featured && !missing.includes(featured) ? featured : undefined;
  const target = homeTarget(book, available ? list.data ?? [] : [], multisig, configured, identity.mode !== "none");
  const returning = target !== undefined && target.kind !== "featured";
  const treasury = target ? <Treasury key={target.multisig} target={target} /> : null;
  return (
    <div className="lp-home" data-testid="landing">
      {returning ? treasury : <Welcome />}
      <Alternatives returning={returning} connected={identity.mode === "wallet"} matches={matches} />
      {!returning && identity.mode === "none" && !book.current && !book.added.length ? <PaymentExample /> : null}
      {discover && failure.failed ? (
        <Problem failure={failure} text="Couldn’t refresh your squadron list." retry={() => void list.refetch()} />
      ) : discover && list.isPending && !returning ? (
        <p role="status" className="os-t-body-small os-muted">Looking for squadrons…</p>
      ) : null}
      {!returning ? treasury : null}
      <UnavailableSquadrons query={list} addresses={missing} names={book.names} testId="landing-unavailable" />
      {available ? <DiscoveryCoverage query={list} testId="landing-search" /> : null}
      <nav className="lp-links os-t-body-small" aria-label="Resources" data-testid="landing-links">
        {configured && configured !== target?.multisig && !book.archived.includes(configured) ? (
          <Link to={`/s/${configured}`} data-testid="landing-open-live">Featured squadron <Glyph name="right" /></Link>
        ) : null}
        {returning && identity.mode !== "wallet" ? (
          <Link to="/connect" data-testid="landing-connect"><Glyph name="wallet" /> Find with wallet</Link>
        ) : null}
        <Link to="/agent">Try the treasury agent <Glyph name="right" /></Link>
        <Link to="/intelligence">Treasury exposure <Glyph name="right" /></Link>
        <Link to="/proof" data-testid="landing-proof"><Glyph name="doc" /> Transaction proof</Link>
        {links.apk ? <a href={links.apk} target="_blank" rel="noopener noreferrer" data-testid="landing-apk">Android <Glyph name="external" /></a> : null}
        {links.repo ? <a href={links.repo} target="_blank" rel="noopener noreferrer" data-testid="landing-repo">Source <Glyph name="external" /></a> : null}
      </nav>
    </div>
  );
}
