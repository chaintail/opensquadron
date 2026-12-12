/**
 * The intelligence panel on S10 (`DetailPanelInput`, panel id `intel`): one verdict, the number that
 * decided it, the tolerance, one row per check and a way into S18. A proposal with no checks shows
 * nothing: the panel is absent, never an empty card. It never replaces the simulation verdict bar.
 */
import "../../features/intel/runtime.ts";
import type { ReactElement } from "react";
import type { DetailPanelInput } from "@opensquadron/contracts";
import { Button, Glyph, KitStyles, SectionHead } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { checksHref, bpsText, panelRows, priceSources, usesCoingecko } from "../../features/intel/model.ts";
import { AttributionRow, Bone, CheckRow, Note, ReadingChip, VerdictChip } from "../../features/intel/parts.tsx";
import { IntelStyles } from "../../features/intel/styles.ts";
import { PriceNotice } from "../../features/market/PriceComparison.tsx";
import { useChecks } from "../../features/intel/useChecks.ts";
import { W } from "../../features/intel/words.ts";

const OPEN = new Set(["active", "approved", "draft"]);

function Skeleton(): ReactElement {
  return (
    <div className="ik-skel" aria-hidden="true" data-testid="s10-intel-loading">
      <Bone className="ck-bone--head" />
      {[0, 1, 2].map((i) => (
        <div key={i} className="ck-row">
          <Bone />
          <Bone />
        </div>
      ))}
    </div>
  );
}

export default function IntelPanel({ proposal }: DetailPanelInput): ReactElement | null {
  return OPEN.has(proposal.status) ? <OpenChecks proposal={proposal} /> : null;
}

function OpenChecks({ proposal }: DetailPanelInput): ReactElement | null {
  const c = useChecks(proposal);
  if (c.state === "ready" && c.views.length === 0) return null;

  const rows = panelRows(c.views);
  const market = c.views.some((v) => v.market);
  const sources = priceSources(c.views);
  const tol = W.tolerance(c.appliedText ?? bpsText(c.toleranceBps));

  let body: ReactElement;
  if (c.state === "loading") {
    body = <Skeleton />;
  } else if (c.state === "error") {
    body = (
      <Note testId="s10-intel-error" action={<Button tone="secondary" small onClick={() => void c.run()}>{W.tryAgain}</Button>}>
        {W.couldNot}
      </Note>
    );
  } else {
    body = (
      <>
        {c.stale ? (
          <Note testId={c.initialError ? "s10-intel-error" : "s10-intel-stale"} action={<Button tone="secondary" small onClick={() => void c.run()}>{W.tryAgain}</Button>}>
            {W.couldNot}
          </Note>
        ) : null}
        <div className="ik-verdict" data-verdict={c.summary.verdict}>
          <VerdictChip verdict={c.summary.verdict} testId="s10-intel-verdict" />
          <p className="ik-verdict__fig os-t-figure" data-testid="s10-intel-figure">{c.summary.headline}</p>
          {market ? <p className="ik-verdict__tol os-t-caption" data-testid="s10-intel-tolerance">{tol}</p> : null}
        </div>
        <PriceNotice assets={c.assets} checks={c.checks} now={c.now} multisig={proposal.multisig} gapsOnly />
        <ul className="ck-list" aria-label={W.checks}>
          {rows.map((v) => (
            <CheckRow key={v.key} view={v} now={c.now} testId={`s10-intel-row-${v.key}`} />
          ))}
        </ul>
        <div className="ik-foot">
          {usesCoingecko(rows) ? <AttributionRow testId="s10-intel-attribution" /> : null}
          <Link className="ck-all os-t-label" to={checksHref(proposal.multisig, proposal.index)} data-testid="s10-intel-all">
            {W.allChecks(c.summary.total)}
            <Glyph name="right" />
          </Link>
        </div>
      </>
    );
  }

  return (
    <section className="ik" aria-labelledby="ik-head" id="s10-panel-intel-anchor">
      <KitStyles />
      <IntelStyles />
      <SectionHead
        title={W.checks}
        id="ik-head"
        action={
          sources.length > 0 ? (
            <span className="os-tags">
              {sources.map((r) => (
                <ReadingChip key={r.source} reading={r} now={c.now} />
              ))}
            </span>
          ) : undefined
        }
      />
      <div className="os-card ik-card" data-testid="s10-panel-intel" data-state={c.state} data-verdict={c.state === "ready" ? c.summary.verdict : undefined} aria-busy={c.state === "loading"}>
        {body}
      </div>
    </section>
  );
}
