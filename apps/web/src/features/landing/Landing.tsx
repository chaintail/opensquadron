/**
 * The first screen a visitor sees, with no wallet: the live squadron's treasury, the short it
 * holds, the hedge proposal that opened it and which keys approved it. Links to the Proof page,
 * the Android build and the source sit under the figures.
 *
 * The one action on the page is opening the hedge proposal, so its strip is the only strip. The
 * page reads and signs nothing.
 */
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AllocationBar, Button, CheckChip, Formation, FlightStrip, Glyph, KeyText, MoneyDisplay, Money, SectionHead,
  SettlementChip, SourceChip, Tag, ToneTag, KitStyles, age, clock, shortKey, tokenAmount, usd,
} from "@opensquadron/ui-web";
import type { Segment } from "@opensquadron/ui-web";
import type { Address, ProposalView, SquadronOverview } from "@opensquadron/contracts";
import { Link, ReadErrorText, isAddress, navigate, readFailure, useIdentity } from "../../app/index.ts";
import { useOverview, usePositions, useProposals, useSquadrons } from "../../data/api/index.ts";
import { useProofSquadron } from "../proof/source.ts";
import { readLinks } from "./links.ts";
import {
  assetSegments, hedgeTitle, openAction, pickHedge, positionRows, priceReading, ruleLine, signerRows, stripState, voterCount,
} from "./model.ts";
import type { PositionRow, Signer } from "./model.ts";
import "./landing.css";

/** A price reading older than this shows as old. */
const FRESH_MS = 120_000;
const NOW_TICK_MS = 15_000;

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(t);
  }, []);
  return now;
}

/* ---------- parts ---------- */

interface HeroModel {
  nav: string;
  rule: string;
  segments: Segment[];
  reading?: ReturnType<typeof priceReading>;
  watchOnly: boolean;
}

function Hero({ model, now }: { model: HeroModel; now: number }) {
  return (
    <section className="os-card lp-hero" aria-labelledby="lp-nav-label" data-testid="landing-hero">
      <span className="lp-mark lp-mark--tl" aria-hidden />
      <span className="lp-mark lp-mark--tr" aria-hidden />
      <span className="lp-mark lp-mark--bl" aria-hidden />
      <span className="lp-mark lp-mark--br" aria-hidden />
      <div className="flex items-center justify-between gap-2">
        <h1 id="lp-nav-label" className="os-t-placard m-0 text-text-secondary">
          Net asset value
        </h1>
        <span className="flex flex-wrap items-center justify-end gap-2">
          {model.reading ? <SourceChip reading={model.reading} now={now} freshMs={FRESH_MS} testId="landing-source" /> : null}
          {model.watchOnly ? <ToneTag tone="muted" testId="landing-watch-only">Watch only</ToneTag> : null}
        </span>
      </div>
      <div className="mt-3">
        <MoneyDisplay value={model.nav} rounding="halfEven" testId="landing-nav" />
      </div>
      <p className="os-t-body m-0 mt-3 text-text-secondary" data-testid="landing-rule">
        {model.rule}
      </p>
      <div className="mt-4">
        <AllocationBar segments={model.segments} label="Holdings by asset" testId="landing-alloc" />
      </div>
    </section>
  );
}

function LinkRow({ repo, apk, connected, multisig }: { repo?: string | undefined; apk?: string | undefined; connected: boolean; multisig?: Address | undefined }) {
  return (
    <nav className="lp-links" aria-label="Links" data-testid="landing-links">
      <Link to="/proof" className="os-btn os-btn--secondary os-btn--small" data-testid="landing-proof">
        Proof
        <Glyph name="right" />
      </Link>
      {connected && multisig ? (
        <Link to={`/s/${multisig}`} className="os-btn os-btn--secondary os-btn--small" data-testid="landing-overview">
          Open overview
          <Glyph name="right" />
        </Link>
      ) : null}
      {apk ? (
        <a href={apk} target="_blank" rel="noopener noreferrer" className="os-btn os-btn--secondary os-btn--small" data-testid="landing-apk">
          Android
          <Glyph name="right" />
        </a>
      ) : null}
      {repo ? (
        <a href={repo} target="_blank" rel="noopener noreferrer" className="os-btn os-btn--secondary os-btn--small" data-testid="landing-repo">
          Source
          <Glyph name="right" />
        </a>
      ) : null}
    </nav>
  );
}

interface HedgeModel {
  index: string;
  title: string;
  state: ReturnType<typeof stripState>;
  executed: boolean;
  amountUsd?: string | undefined;
  simulated: boolean;
  keeper: boolean;
  ageMs: number;
  threshold: number;
  signers: Signer[];
  href: string;
}

function hedgeModel(p: ProposalView, overview: SquadronOverview, now: number): HedgeModel {
  const open = openAction(p);
  return {
    index: p.index,
    title: hedgeTitle(p),
    state: stripState(p),
    executed: p.status === "executed",
    amountUsd: open?.sizeUsd,
    simulated: p.simulation?.scope === "innerAsVault" && p.simulation.verdict === "confirmed",
    keeper: open?.settle === "keeper",
    ageMs: now - p.statusAt,
    threshold: p.threshold,
    signers: signerRows(overview, p),
    href: `/s/${p.multisig}/proposals/${p.index}`,
  };
}

function Hedge({ model }: { model: HedgeModel }) {
  const checks: ReactNode[] = [];
  if (model.simulated) checks.push(<CheckChip key="sim">Simulated as vault</CheckChip>);
  if (model.keeper) checks.push(<CheckChip key="keeper" tone="none">Fill by keeper</CheckChip>);
  const approved = model.signers.filter((s) => s.approved).length;
  const rejected = model.signers.filter((s) => s.rejected).length;
  return (
    <FlightStrip
      state={model.state}
      index={`#${model.index}`}
      kind="Hedge"
      age={age(model.ageMs)}
      title={model.title}
      amount={model.amountUsd ? <Money value={model.amountUsd} rounding="halfEven" /> : undefined}
      checks={checks}
      end={
        <span className="inline-flex items-center gap-2">
          {model.executed ? (
            <ToneTag tone="pass" glyph="check">Executed</ToneTag>
          ) : (
            <Formation threshold={model.threshold} approved={approved} rejected={rejected} voters={model.signers.length} />
          )}
          <span className="text-text-muted" aria-hidden>
            <Glyph name="right" />
          </span>
        </span>
      }
      onSelect={() => navigate(model.href)}
      testId="landing-hedge"
    />
  );
}

function Signers({ rows, voted }: { rows: Signer[]; voted: boolean }) {
  return (
    <ul className="lp-rows os-card" aria-label="Signers" data-testid="landing-signers">
      {rows.map((s, i) => (
        <li key={`${i}-${s.key}`} className="flex items-center gap-3 px-4 py-3" data-testid={`landing-signer-${i}`}>
          <span className={s.approved ? "text-text-primary" : "text-line-strong"} aria-hidden>
            <Glyph name={s.approved ? "dart" : "dartOpen"} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="os-t-label truncate">{s.label ?? shortKey(s.key)}</span>
            <KeyText value={s.key} />
          </span>
          {voted ? (
            <span className="os-t-caption text-text-secondary whitespace-nowrap">{s.rejected ? "Rejected" : s.approved ? "Approved" : "Not yet"}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function PositionList({ rows }: { rows: PositionRow[] }) {
  return (
    <ul className="lp-rows os-card" aria-label="Open positions" data-testid="landing-positions">
      {rows.map((r, i) => (
        <li key={r.key} className="flex flex-col gap-3 px-4 py-3" data-testid={`landing-position-${i}`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="os-t-placard whitespace-nowrap text-text-secondary">{r.venue}</span>
            {r.vault ? <span className="os-t-placard whitespace-nowrap text-text-secondary">{r.vault}</span> : null}
            <span className="ml-auto">{r.settlement ? <SettlementChip settlement={r.settlement} /> : null}</span>
          </div>
          <p className="os-t-heading m-0">{`${r.side} ${tokenAmount(r.size, r.symbol, 9, "towardZero")}`}</p>
          <dl className="m-0 grid grid-cols-2 gap-4">
            <div className="lp-fact">
              <dt className="os-t-placard text-text-muted">Notional</dt>
              <dd className="os-t-figure">{usd(r.notionalUsd, "halfEven")}</dd>
            </div>
            <div className="lp-fact">
              <dt className="os-t-placard text-text-muted">Open P&amp;L</dt>
              <dd className="os-t-figure">
                <Money value={r.pnlUsd} rounding="halfEven" signed />
              </dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** Says what is missing and what fills it, with one way on. */
function Empty({ title, line, action, testId }: { title: string; line: string; action?: ReactNode; testId: string }) {
  return (
    <div className="lp-note lp-note--col" data-testid={testId}>
      <p className="os-t-label">{title}</p>
      <p className="os-t-body text-text-secondary">{line}</p>
      {action}
    </div>
  );
}

/** Says what went wrong next to where it went wrong, with the fix. */
function Problem({ text, onRetry, testId, tone = "stop", error, retrying = false }: { text: string; onRetry: () => void; testId: string; tone?: "stop" | "review"; error?: unknown; retrying?: boolean }) {
  return (
    <div className={`lp-note lp-note--${tone}`} role="alert" data-testid={testId}>
      <p className="os-t-body"><ReadErrorText error={error} retrying={retrying} fallback={text} /></p>
      <Button small tone="secondary" onClick={onRetry} testId={`${testId}-retry`}>
        Try again
      </Button>
    </div>
  );
}

/* ---------- stand-in content for the skeleton: the same parts at their loaded size ---------- */

const STAND_IN_HERO: HeroModel = {
  nav: "16587.43",
  rule: ruleLine(2, 3),
  segments: [
    { key: "a", label: "USDC", value: "94", share: "94.2%", pattern: "solid" },
    { key: "b", label: "SOL", value: "6", share: "5.8%", pattern: "hatch" },
  ],
  watchOnly: true,
};
const STAND_IN_HEDGE: HedgeModel = {
  index: "4",
  title: "Open a short SOL-PERP position on Jupiter",
  state: "waiting",
  executed: false,
  amountUsd: "483.70",
  simulated: true,
  keeper: true,
  ageMs: 3_600_000,
  threshold: 2,
  signers: [
    { key: "11111111111111111111111111111111", agent: false, approved: false, rejected: false, label: "Signer" },
    { key: "11111111111111111111111111111111", agent: false, approved: false, rejected: false, label: "Signer" },
    { key: "11111111111111111111111111111111", agent: false, approved: false, rejected: false, label: "Signer" },
  ],
  href: "/",
};
const STAND_IN_POSITIONS: PositionRow[] = [
  { key: "p", venue: "Jupiter Perps", vault: "Vault 0", side: "Short", symbol: "SOL", size: "3.5", notionalUsd: "483.70", pnlUsd: "15.05", settlement: { state: "filled" } },
];

/* ---------- the page ---------- */

interface FrameProps {
  hero: ReactNode;
  links: ReactNode;
  hedge: ReactNode;
  position: ReactNode;
  signers: ReactNode;
  skeleton?: boolean;
}

/**
 * The page in its one layout. Phone order: figures, links, hedge, position, signers. From 1280 px
 * two columns of 62 and 38 percent: figures, links and position on the left, hedge and signers on
 * the right. The loading page is this frame with stand-in parts.
 */
function Frame({ hero, links, hedge, position, signers, skeleton }: FrameProps) {
  const head = (title: string, id: string) => <SectionHead title={title} id={id} />;
  return (
    <div
      className={`lp-bridge mx-auto flex w-full max-w-[var(--layout-content-max)] flex-col gap-[var(--layout-section-gap-phone)] xl:grid xl:grid-cols-[62fr_38fr] xl:items-start xl:gap-x-[var(--layout-column-gap-wide)] ${skeleton ? "lp-skel" : ""}`}
      aria-busy={skeleton ? true : undefined}
      data-testid="landing"
    >
      <div className="contents xl:flex xl:flex-col xl:gap-[var(--layout-section-gap-desktop)]">
        <div className="order-1 flex flex-col gap-4">
          {hero}
          {links}
        </div>
        <section className="order-4" aria-labelledby="lp-position">
          {head("Open position", "lp-position")}
          {position}
        </section>
      </div>
      <div className="contents xl:flex xl:flex-col xl:gap-[var(--layout-section-gap-desktop)]">
        <section className="order-3" aria-labelledby="lp-hedge">
          {head("Hedge proposal", "lp-hedge")}
          {hedge}
        </section>
        <section className="order-5" aria-labelledby="lp-signers">
          {head("Signers", "lp-signers")}
          {signers}
        </section>
      </div>
    </div>
  );
}

function Skeleton({ repo, apk }: { repo?: string | undefined; apk?: string | undefined }) {
  return (
    <Frame
      skeleton
      hero={<Hero model={STAND_IN_HERO} now={0} />}
      links={<LinkRow connected={false} repo={repo} apk={apk} />}
      hedge={<Hedge model={STAND_IN_HEDGE} />}
      position={<PositionList rows={STAND_IN_POSITIONS} />}
      signers={<Signers rows={STAND_IN_HEDGE.signers} voted />}
    />
  );
}

export function Landing() {
  const links = useMemo(() => readLinks(import.meta.env as unknown as Record<string, unknown>), []);
  const configured = links.squadron !== undefined && isAddress(links.squadron) ? links.squadron : undefined;
  const { identity } = useIdentity();
  const now = useNow();
  const proofSquadron = useProofSquadron();

  const list = useSquadrons({}, { enabled: configured === undefined });
  const multisig: Address | undefined = configured ?? list.data?.[0]?.multisig;
  const on = multisig !== undefined;
  const at = multisig ?? "";
  const overview = useOverview({ multisig: at }, { enabled: on });
  const positions = usePositions({ multisig: at }, { enabled: on });
  const proposals = useProposals({ multisig: at }, { enabled: on });

  const retryAll = () => {
    if (configured === undefined) void list.refetch();
    void overview.refetch();
    void positions.refetch();
    void proposals.refetch();
  };

  // Nothing to look at yet: the squadron is being found or its first read is on the way.
  const finding = configured === undefined && list.isPending;
  // A rate-limited read waiting for its automatic retry shows the wait instead of the skeleton.
  const overviewFailure = readFailure(overview);
  if (finding || (on && overview.isPending && !overviewFailure.retrying)) {
    return (
      <>
        <KitStyles />
        <Skeleton repo={links.repo} apk={links.apk} />
      </>
    );
  }

  if (configured === undefined && list.isError) {
    return (
      <Shell>
        <Problem text="Could not read the squadron from either endpoint." onRetry={retryAll} testId="landing-error" error={list.error} />
      </Shell>
    );
  }
  if (!on) {
    return (
      <Shell>
        <Empty
          testId="landing-empty"
          title="No squadron to show"
          line="Its value, its short and its approvals appear here."
          action={
            <span className="flex flex-wrap items-center gap-2">
              {proofSquadron ? (
                <Link to={`/s/${proofSquadron}`} className="os-btn os-btn--primary os-btn--small" data-testid="landing-open-live">
                  View a live squadron
                  <Glyph name="right" />
                </Link>
              ) : null}
              <Link to="/proof" className="os-btn os-btn--secondary os-btn--small">
                Proof
                <Glyph name="right" />
              </Link>
            </span>
          }
        />
      </Shell>
    );
  }
  if (!overview.data) {
    return (
      <Shell>
        <Problem text="Could not read the squadron from either endpoint." onRetry={retryAll} testId="landing-error" error={overviewFailure.error} retrying={overviewFailure.retrying} />
      </Shell>
    );
  }

  const data = overview.data;
  const hero: HeroModel = {
    nav: data.navUsd,
    rule: ruleLine(data.snapshot.threshold, voterCount(data)),
    segments: assetSegments(data.balances),
    reading: priceReading(data.balances),
    watchOnly: identity.mode !== "wallet",
  };
  // The last read failed after an earlier one succeeded: the figures stay, marked with their time.
  const stale = overview.isError;

  const hedge = proposals.data ? pickHedge(proposals.data) : undefined;
  const hedgeView = hedge ? hedgeModel(hedge, data, now) : undefined;
  const rows = positions.data ? positionRows(data.snapshot, positions.data) : [];
  const signers = signerRows(data, hedge);

  return (
    <Shell>
      {stale ? (
        <Problem
          tone="review"
          text={`Showing values from ${clock(data.observedAt, now)}.`}
          onRetry={retryAll}
          testId="landing-stale"
        />
      ) : null}
      <Frame
        hero={<Hero model={hero} now={now} />}
        links={<LinkRow repo={links.repo} apk={links.apk} connected={identity.mode === "wallet"} multisig={multisig} />}
        hedge={
          proposals.isPending ? (
            <div className="lp-skel" aria-busy>
              <Hedge model={STAND_IN_HEDGE} />
            </div>
          ) : proposals.isError ? (
            <Problem text="Could not read proposals from either endpoint." onRetry={() => void proposals.refetch()} testId="landing-hedge-error" error={proposals.error} />
          ) : hedgeView ? (
            <Hedge model={hedgeView} />
          ) : (
            <Empty testId="landing-hedge-empty" title="No hedge yet" line="The proposal that opens a short shows here." />
          )
        }
        position={
          positions.isPending ? (
            <div className="lp-skel" aria-busy>
              <PositionList rows={STAND_IN_POSITIONS} />
            </div>
          ) : positions.isError ? (
            <Problem text="Could not read positions from either endpoint." onRetry={() => void positions.refetch()} testId="landing-positions-error" error={positions.error} />
          ) : rows.length > 0 ? (
            <PositionList rows={rows} />
          ) : (
            <Empty testId="landing-positions-empty" title="No open position" line="A hedge shows here once its order fills." />
          )
        }
        signers={signers.length > 0 ? <Signers rows={signers} voted={hedge !== undefined} /> : <Empty testId="landing-signers-empty" title="No signers" line="Keys that can vote show here." />}
      />
    </Shell>
  );
}

/** The kit stylesheet once, and the vertical rhythm between a note and the page. */
function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <KitStyles />
      <div className="lp-bridge mx-auto flex w-full max-w-[var(--layout-content-max)] flex-col gap-[var(--layout-section-gap-phone)] pt-2">{children}</div>
    </>
  );
}
