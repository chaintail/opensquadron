/**
 * What the person reads before creating: each action with its before and after, and for a removal the
 * two checks the plan asks for (PLAN 3.3): the spending limits that name the key, which are removed in
 * the same proposal, and the approved proposals that stay approved.
 */
import { describe } from "@opensquadron/decode";
import type { ConfigDecoded } from "@opensquadron/decode";
import type { Address, ProposalView, SpendingLimitView } from "@opensquadron/contracts";
import { Glyph, ToneTag } from "@opensquadron/ui-web";
import { amountText } from "../members/model.ts";
import { W } from "../members/words.ts";
import { proposalTitle } from "../proposals/Strip.tsx";
import { detailHref } from "../proposals/model.ts";
import { Link } from "../../app/index.ts";
import { shorten } from "./model.ts";
import type { ApprovedRow } from "./model.ts";
import { C } from "./words.ts";

/** A bar the size of the value it stands for, so nothing moves when data arrives. */
export function Skel({ wide }: { wide?: boolean }) {
  return <span className={wide ? "wc-skel wc-skel--wide" : "wc-skel"} aria-hidden />;
}

/** One `config` action as `decode` words it: the title, then the line before and the line after. */
export function BeforeAfter({ actions, nameOf, loading }: { actions: readonly ConfigDecoded[]; nameOf: (key: Address) => string; loading: boolean }) {
  return (
    <section className="wc-card os-card" aria-label={C.beforeAfter} data-testid="wc-diff" aria-busy={loading}>
      <h2 className="os-t-placard wc-card__title">{C.beforeAfter}</h2>
      {actions.length === 0 ? (
        <p className="os-t-body wc-empty" data-testid="wc-diff-empty">
          {loading ? <Skel wide /> : C.nothingYet}
        </p>
      ) : (
        <ol className="wc-actions">
          {actions.map((a, n) => (
            <li key={n} className="wc-action" data-testid={`wc-action-${n}`} data-op={a.op}>
              <h3 className="os-t-label wc-action__title" data-testid={`wc-action-${n}-title`}>
                {describe(a).title}
              </h3>
              <dl className="wc-lines">
                <dt className="os-t-caption">{C.before}</dt>
                <dd className="os-t-body" data-testid={`wc-action-${n}-before`} title={a.before}>
                  {shorten(a.before, nameOf)}
                </dd>
                <dt className="os-t-caption">{C.after}</dt>
                <dd className="os-t-body" data-testid={`wc-action-${n}-after`} title={a.after}>
                  {shorten(a.after, nameOf)}
                </dd>
              </dl>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function limitWho(l: SpendingLimitView, nameOf: (key: Address) => string): string {
  return l.members.map(nameOf).join(", ");
}

/** Spending limits and approved proposals around a removal. */
export function RemoveChecks({ limits, approved, proposals, nameOf, leaving }: { limits: readonly SpendingLimitView[]; approved: readonly ApprovedRow[]; proposals: readonly ProposalView[]; nameOf: (key: Address) => string; leaving: Address }) {
  const byIndex = new Map(proposals.map((p) => [p.index, p]));
  const review = (index: string) => {
    const proposal = byIndex.get(index);
    return proposal ? (
      <Link className="wc-review os-t-label wc-row__main" to={detailHref(proposal.multisig, index, "active")}>
        <span>Review #{index} {proposalTitle(proposal)}</span>
        <Glyph name="right" />
      </Link>
    ) : <span className="wc-row__main">Proposal #{index}</span>;
  };
  return (
    <section className="wc-card os-card" aria-label={C.checksTitle} data-testid="wc-checks">
      <h2 className="os-t-placard wc-card__title">
        {C.checksTitle} <span className="wc-who" data-testid="wc-checks-who">{nameOf(leaving)}</span>
      </h2>

      <h3 className="os-t-label wc-sub" data-testid="wc-limits-title">
        {C.limitsTitle} <span className="wc-count" data-testid="wc-limits-count">{limits.length}</span>
      </h3>
      {limits.length === 0 ? (
        <p className="os-t-body wc-empty" data-testid="wc-limits-none">
          {C.limitsNone}
        </p>
      ) : (
        <>
          <ul className="wc-rows" data-testid="wc-limits">
            {limits.map((l, n) => (
              <li key={l.address} className="wc-row" data-testid={`wc-limit-${n}`}>
                <span className="os-t-label wc-row__main" data-numeric="">
                  {amountText(l.mint, l.amount)} {W.per[l.period]}
                </span>
                <span className="os-t-caption wc-row__sub">
                  {limitWho(l, nameOf)}
                  {l.destinations.length === 0 ? `, ${C.anyAddress}` : `, ${l.destinations.length} ${l.destinations.length === 1 ? "address" : "addresses"}`}
                </span>
              </li>
            ))}
          </ul>
          <p className="os-t-caption wc-note" data-testid="wc-limits-note">
            <Glyph name="check" />
            {C.limitsNote}
          </p>
        </>
      )}

      <h3 className="os-t-label wc-sub" data-testid="wc-approved-title">
        {C.approvedTitle} <span className="wc-count" data-testid="wc-approved-count">{approved.length}</span>
      </h3>
      {approved.length === 0 ? (
        <p className="os-t-body wc-empty" data-testid="wc-approved-none">
          {C.approvedNone}
        </p>
      ) : (
        <>
          <ul className="wc-rows" data-testid="wc-approved">
            {approved.map((a) => (
              <li key={a.index} className="wc-row" data-testid={`wc-approved-${a.index}`} data-by-key={a.approvedByKey}>
                {review(a.index)}
                {a.approvedByKey ? (
                  <ToneTag tone="review" glyph={null} testId={`wc-approved-${a.index}-by`}>
                    {C.approvedByKey}
                  </ToneTag>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="os-t-caption wc-note" data-testid="wc-approved-note">
            <Glyph name="check" />
            {C.approvedNote}
          </p>
        </>
      )}
    </section>
  );
}
