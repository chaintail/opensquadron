/**
 * Edit mode: each value of the "Policy" group becomes a field in place, with its unit after the
 * input. Rows keep their names, tags and order; the on-chain group is not editable here (changing
 * those is a config proposal, S12).
 */
import type { ReactNode } from "react";
import { Tag } from "@opensquadron/ui-web";
import type { Draft } from "./model.ts";
import { NumberField, Switch } from "./parts.tsx";
import { W } from "./words.ts";

export interface EditProps {
  draft: Draft;
  onChange: (next: Draft) => void;
  errors: Record<string, string>;
  /** Fields whose error is on show: the ones edited, and all of them after a press on "Sign policy". */
  shown: ReadonlySet<string>;
  onTouch: (field: string) => void;
}

function Row({ id, name, children }: { id: string; name: string; children: ReactNode }) {
  return (
    <li className="pl-rule pl-rule--edit" data-testid={`s23-rule-${id}`} data-tag="policy">
      <span className="pl-rule__name os-t-label">{name}</span>
      <span className="pl-rule__fields">{children}</span>
      <span className="pl-rule__tag">
        <Tag id="policy" />
      </span>
    </li>
  );
}

export function EditRows({ draft, onChange, errors, shown, onTouch }: EditProps) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const field = (id: string, label: string, value: string, unit: string, put: (v: string) => void, inputMode: "decimal" | "numeric" = "decimal") => (
    <NumberField
      key={id}
      id={`s23-input-${id}`}
      testId={`s23-field-${id}`}
      label={label}
      value={value}
      unit={unit}
      inputMode={inputMode}
      error={shown.has(id) ? errors[id] : undefined}
      onChange={(v) => {
        onTouch(id);
        put(v);
      }}
    />
  );
  return (
    <>
      <Row id="monthlySpend" name={W.rule.monthlySpend}>
        {field("monthlySpendUsd", W.rule.monthlySpend, draft.monthlySpendUsd, W.units.usd, (v) => set({ monthlySpendUsd: v }))}
      </Row>
      <Row id="runway" name={W.rule.runway}>
        {field("minRunwayMonths", W.rule.runway, draft.minRunwayMonths, W.units.months, (v) => set({ minRunwayMonths: v }), "numeric")}
      </Row>
      <Row id="singleAsset" name={W.rule.singleAsset}>
        {field("maxSingleAssetPct", W.rule.singleAsset, draft.maxSingleAssetPct, W.units.pct, (v) => set({ maxSingleAssetPct: v }), "numeric")}
      </Row>
      <Row id="executionDiscount" name={W.rule.executionDiscount}>
        {field("maxExecutionDiscountBps", W.rule.executionDiscount, draft.maxExecutionDiscountPct, W.units.pct, (v) => set({ maxExecutionDiscountPct: v }))}
      </Row>
      <Row id="providerSpread" name={W.rule.providerSpread}>
        {field("maxProviderSpreadBps", W.rule.providerSpread, draft.maxProviderSpreadPct, W.units.pct, (v) => set({ maxProviderSpreadPct: v }))}
      </Row>
      <Row id="poolImpact" name={W.rule.poolImpact}>
        {field("maxPoolImpactBps", W.rule.poolImpact, draft.maxPoolImpactPct, W.units.pct, (v) => set({ maxPoolImpactPct: v }))}
      </Row>
      <Row id="hedgeBand" name={W.rule.hedgeBand}>
        {draft.hedge.map((h, i) => (
          <span className="pl-band" key={h.symbol}>
            <span className="os-t-label pl-band__symbol">{h.symbol}</span>
            {field(`hedgeBand-${h.symbol}-min`, `${W.rule.hedgeBand} ${h.symbol} min`, h.min, W.units.pct, (v) => set({ hedge: draft.hedge.map((x, j) => (j === i ? { ...x, min: v } : x)) }), "numeric")}
            {field(`hedgeBand-${h.symbol}-max`, `${W.rule.hedgeBand} ${h.symbol} max`, h.max, W.units.pct, (v) => set({ hedge: draft.hedge.map((x, j) => (j === i ? { ...x, max: v } : x)) }), "numeric")}
          </span>
        ))}
      </Row>
      <Row id="leverage" name={W.rule.leverage}>
        {field("maxLeverage", W.rule.leverage, draft.maxLeverage, W.units.x, (v) => set({ maxLeverage: v }))}
      </Row>
      <Row id="agentMayPropose" name={W.rule.agentMayPropose}>
        <Switch on={draft.mayPropose} label={W.rule.agentMayPropose} onChange={(on) => set({ mayPropose: on })} testId="s23-field-agentMayPropose" />
      </Row>
      <Row id="agentDailyProposals" name={W.rule.agentDailyProposals}>
        {field("agentDailyProposals", W.rule.agentDailyProposals, draft.maxProposalsPerDay, W.units.perDay, (v) => set({ maxProposalsPerDay: v }), "numeric")}
      </Row>
    </>
  );
}
