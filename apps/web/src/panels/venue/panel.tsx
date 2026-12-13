/** Proposal terms are immutable. Only a single, outstanding order can have a live estimate. */
import { useContext, useEffect, useReducer, type ReactNode } from "react";
import type { DetailPanelInput, Exact, ProposalView } from "@opensquadron/contracts";
import { abs, compare, divide, multiply } from "@opensquadron/risk";
import { KeyText, MeterRows, SectionHead, SourceChip, Tag } from "@opensquadron/ui-web";
import { useOverview, usePositions, useVenueMarkets } from "../../data/api/index.ts";
import { positive } from "../../data/market/prices.ts";
import { ReviewedSquadron } from "../../features/proposals/venueContext.ts";
import { VENUE_WORDS } from "../../features/proposals/words.ts";
import {
  exactUnits, exactUsd, fundingTerm, isMovement, isOrder, sizeTerms, venueTerms, type Movement, type Order,
} from "../../features/proposals/venueTerms.ts";
import { estimate, FRESH_MS, nextExpiry, reference } from "./review.ts";

const css = `
.vp{margin-top:var(--spacing-5)}
.vp-card{padding:0 var(--spacing-4);overflow-wrap:anywhere}
.vp-part{padding:var(--spacing-4) 0}
.vp-part+.vp-part{border-top:var(--stroke-hairline) solid var(--color-line-subtle)}
.vp-title{display:flex;align-items:center;flex-wrap:wrap;gap:var(--spacing-2);margin:0 0 var(--spacing-3)}
.vp-kv{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr);gap:var(--spacing-2) var(--spacing-3);margin:0}
.vp-kv dt,.vp-note{color:var(--color-text-secondary)}
.vp-kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.vp-kv .os-key{text-align:left;max-width:100%}
.vp-kv .os-key__text{overflow-wrap:anywhere}
.vp-kv .os-copy{margin:0;width:44px;height:44px}
.vp-kv .os-copy::after{inset:0}
.vp-mark{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap;gap:var(--spacing-2)}
.vp-note{margin:var(--spacing-2) 0 0}
.vp-x{margin-top:var(--spacing-4)}
.vp-x>.os-t-placard{display:block;margin-bottom:var(--spacing-3);color:var(--color-text-secondary)}
.vp-x>div+div{margin-top:var(--spacing-2)}
`;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

function Terms({ action, index }: { action: Order | Movement; index: number }) {
  const order = isOrder(action) ? action : undefined;
  const size = order && sizeTerms(order);
  const title = isMovement(action) ? (action.direction === "deposit" ? "Deposit step" : "Withdrawal step") + " · Instruction " + (index + 1)
    : (action.kind === "perp.open" ? "Open " : "Close ") + action.side + " · " + action.market;
  return <section className="vp-part" data-testid="s10-venue-term" aria-labelledby={"vp-term-" + index}>
    <h3 className="vp-title os-t-label" id={"vp-term-" + index}>
      {title} · {VENUE_WORDS[action.venue]}{action.venue === "percolator" && <Tag id="experimental" />}
    </h3>
    <dl className="vp-kv os-t-body">
      {order && size && <>
        {size.base && <Fact label="Position size">{size.base}</Fact>}
        {size.notional && <Fact label="Position notional">{exactUsd(order.sizeUsd!)}</Fact>}
        {!size.base && !size.notional && <Fact label="Position size">No exact amount specified</Fact>}
        {order.collateral && <Fact label="Collateral">{fundingTerm(order.collateral)}</Fact>}
        <Fact label="Limit price">{positive(order.limitPrice) ? exactUsd(order.limitPrice) : "Unavailable"}</Fact>
        {order.counterparty && <Fact label={"Counterparty · " + order.counterparty.side}><KeyText value={order.counterparty.account} full /></Fact>}
      </>}
      {isMovement(action) && <Fact label="Instruction amount">{fundingTerm(action)}</Fact>}
      <Fact label={action.venue === "phoenix" ? "Trader account" : action.venue === "percolator" ? "Portfolio account" : "Position account"}>
        <KeyText value={action.account} full />
      </Fact>
    </dl>
  </section>;
}

function Exposure({ asset, before, after }: { asset: string; before: Exact; after: Exact }) {
  const max = compare(abs(before), abs(after)) >= 0 ? abs(before) : abs(after);
  const width = (v: Exact) => compare(max, "0") === 0 ? "0" : divide(multiply(abs(v), "100"), max, { places: 2, rounding: "towardZero" });
  return <div className="vp-x">
    <span className="os-t-placard">Estimated net {asset} exposure · all tracked vaults</span>
    <div data-testid="s10-exposure-before" data-value={before}>
      <MeterRows rows={[{ key: "now", label: "Now", fill: width(before), value: exactUnits(before, asset, 9), pattern: "solid" }]} />
    </div>
    <div data-testid="s10-exposure-after" data-value={after}>
      <MeterRows rows={[{ key: "after", label: "If filled", fill: width(after), value: exactUnits(after, asset, 9), pattern: "hatch" }]} />
    </div>
  </div>;
}

function LiveReference({ proposal, order }: { proposal: ProposalView; order: Order }) {
  const reviewed = useContext(ReviewedSquadron);
  const markets = useVenueMarkets({ venue: order.venue });
  const positions = usePositions({ multisig: proposal.multisig });
  const overview = useOverview({ multisig: proposal.multisig });
  const [, tick] = useReducer(n => n + 1, 0);
  const now = Date.now();
  const ref = reference(order, markets.isError || markets.failureReason || markets.isPaused ? [] : markets.data ?? [], now, markets.dataUpdatedAt);
  const portfolio = {
    reviewed,
    overview: overview.isError || overview.failureReason || overview.isPaused ? undefined : overview.data,
    positions: positions.isError || positions.failureReason || positions.isPaused ? undefined : positions.data,
    positionsAt: positions.dataUpdatedAt,
  };
  const wake = nextExpiry(ref.source, portfolio, now);
  useEffect(() => {
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  useEffect(() => {
    if (wake === undefined) return;
    const timer = setTimeout(tick, Math.max(0, wake - Date.now()));
    return () => clearTimeout(timer);
  }, [wake]);
  const estimateNow = ref.mark ? estimate(proposal, ref.mark, portfolio, now) : undefined;
  const reason = ref.reason ?? (estimateNow && "reason" in estimateNow ? estimateNow.reason : undefined);
  const projection = estimateNow && "before" in estimateNow ? estimateNow : undefined;
  const loading = markets.isPending || ref.mark && (positions.isPending || overview.isPending);

  return <div className="vp-part">
    <dl className="vp-kv os-t-body">
      <Fact label="Reference mark">
        <span className="vp-mark">
          {ref.source && <SourceChip reading={ref.source} now={now} freshMs={FRESH_MS} testId="s10-fill-source" />}
          <span data-testid="s10-reference-mark">{ref.mark ? exactUsd(ref.mark) : markets.isPending ? "Checking…" : "Unavailable"}</span>
        </span>
      </Fact>
      {projection?.liquidation && <Fact label="Current liquidation price">{exactUsd(projection.liquidation)}</Fact>}
    </dl>
    {projection && <>
      <Exposure {...projection} />
      <p className="vp-note os-t-body-small">Assumes a full fill with other holdings unchanged. The fill price may differ from the mark.</p>
    </>}
    {!projection && <p className="vp-note os-t-body-small" role="status" data-testid="s10-exposure-unavailable">
      {loading ? "Checking current exposure…" : "Exposure estimate unavailable. " + reason}
    </p>}
  </div>;
}

export default function VenuePanel({ proposal }: DetailPanelInput) {
  const { orders, movements, mixed } = venueTerms(proposal.actions);
  if (!orders.length && !movements.length) return null;
  const finished = proposal.status === "executed" || proposal.status === "rejected" || proposal.status === "cancelled";
  const single = !mixed && !movements.length && orders.length === 1 ? orders[0] : undefined;
  return <section className="vp" aria-labelledby="vp-head">
    <style href="opensquadron-panel-venue" precedence="default">{css}</style>
    <SectionHead title={finished ? "Recorded venue terms" : "Venue terms"} id="vp-head" />
    <div className="os-card vp-card" data-testid="s10-panel-venue">
      {movements.length > 1 && <p className="vp-part vp-note os-t-body-small">
        Several instructions may move the same funds. The steps below show amounts per instruction.
      </p>}
      {proposal.actions.map((a, i) => isOrder(a) || isMovement(a) ? <Terms action={a} index={i} key={i} /> : null)}
      {finished ? proposal.status === "executed" && orders.length > 0 && <p className="vp-part vp-note os-t-body-small">
        Execution confirms the proposal. Check the venue for the actual fill.
      </p> : single ? <LiveReference proposal={proposal} order={single} />
        : orders.length > 0 && <p className="vp-part vp-note os-t-body-small" data-testid="s10-exposure-unavailable">
          Exposure estimate unavailable. Review each instruction separately.
        </p>}
    </div>
  </section>;
}
